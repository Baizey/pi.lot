import {generateKeyPair, type KeyObject, randomBytes, sign} from "node:crypto";
import {isIP} from "node:net";
import {createSecureContext} from "node:tls";
import type {SecureContext} from "node:tls";
import {promisify} from "node:util";
import forge from "node-forge";

// Forge exposes the same TBSCertificate encoder used by Certificate.sign,
// but @types/node-forge omits it.
declare module "node-forge" {
    namespace pki {
        function getTBSCertificate(certificate: Certificate): forge.asn1.Asn1;
    }
}

const generateKeys = promisify(generateKeyPair);
const RSA_KEY_BITS = 2_048;
const MAX_CACHED_IDENTITIES = 256;
const CERTIFICATE_CLOCK_SKEW_MILLISECONDS = 5 * 60 * 1_000;
const CERTIFICATE_LIFETIME_MILLISECONDS = 24 * 60 * 60 * 1_000;

export type TlsServerCredentials = {
    key: string;
    cert: string;
};

type LeafKeys = {
    publicKey: forge.pki.rsa.PublicKey;
    keyPem: string;
};

type IssuedIdentity = {
    credentials: TlsServerCredentials;
    context?: SecureContext;
};

export class TlsCertificateAuthority {
    private leafKeys?: Promise<LeafKeys>;
    private readonly identities = new Map<string, IssuedIdentity>();
    readonly certificatePem: string;

    private constructor(
        private readonly caKey: KeyObject,
        private readonly caCertificate: forge.pki.Certificate,
    ) {
        this.certificatePem = forge.pki.certificateToPem(caCertificate);
    }

    static async create(): Promise<TlsCertificateAuthority> {
        const {publicKey, privateKey} = await generateKeys("rsa", {modulusLength: RSA_KEY_BITS});
        return new TlsCertificateAuthority(privateKey, createCaCertificate(publicKey, privateKey));
    }

    async secureContext(identity: string): Promise<SecureContext> {
        const issued = await this.issue(identity);
        return issued.context ??= createSecureContext({
            ...issued.credentials,
            minVersion: "TLSv1.2",
        });
    }

    async serverCredentials(identity: string): Promise<TlsServerCredentials> {
        return (await this.issue(identity)).credentials;
    }

    private async issue(identity: string): Promise<IssuedIdentity> {
        const normalized = normalizeIdentity(identity);
        // Only inspected TLS needs a server key. Concurrent first handshakes
        // share its generation within this command and check the cache afterwards.
        const keys = await (this.leafKeys ??= generateLeafKeys());
        const existing = this.identities.get(normalized);
        if (existing) return existing;
        const certificate = createLeafCertificate(
            normalized,
            keys.publicKey,
            this.caCertificate,
            this.caKey,
        );
        const credentials = {
            key: keys.keyPem,
            cert: `${forge.pki.certificateToPem(certificate)}${this.certificatePem}`,
        };
        if (this.identities.size >= MAX_CACHED_IDENTITIES) {
            const oldest = this.identities.keys().next();
            if (!oldest.done) this.identities.delete(oldest.value);
        }
        const issued = {credentials};
        this.identities.set(normalized, issued);
        return issued;
    }
}

async function generateLeafKeys(): Promise<LeafKeys> {
    const {publicKey, privateKey} = await generateKeys("rsa", {modulusLength: RSA_KEY_BITS});
    return {
        publicKey: forge.pki.publicKeyFromPem(publicKey.export({format: "pem", type: "spki"}).toString()),
        keyPem: privateKey.export({format: "pem", type: "pkcs1"}).toString(),
    };
}

function createCaCertificate(publicKey: KeyObject, privateKey: KeyObject): forge.pki.Certificate {
    const certificate = forge.pki.createCertificate();
    certificate.publicKey = forge.pki.publicKeyFromPem(publicKey.export({format: "pem", type: "spki"}).toString());
    certificate.serialNumber = certificateSerial();
    setValidity(certificate);
    const subject = [{name: "commonName", value: "Pilot Session Network CA"}];
    certificate.setSubject(subject);
    certificate.setIssuer(subject);
    certificate.setExtensions([
        {name: "basicConstraints", cA: true, critical: true},
        {
            name: "keyUsage",
            keyCertSign: true,
            cRLSign: true,
            digitalSignature: true,
            critical: true,
        },
        {name: "subjectKeyIdentifier"},
    ]);
    signCertificate(certificate, privateKey);
    return certificate;
}

function createLeafCertificate(
    identity: string,
    publicKey: forge.pki.rsa.PublicKey,
    issuer: forge.pki.Certificate,
    issuerKey: KeyObject,
): forge.pki.Certificate {
    const certificate = forge.pki.createCertificate();
    certificate.publicKey = publicKey;
    certificate.serialNumber = certificateSerial();
    setValidity(certificate);
    certificate.setSubject([{name: "commonName", value: "Pilot Intercepted Endpoint"}]);
    certificate.setIssuer(issuer.subject.attributes);
    certificate.setExtensions([
        {name: "basicConstraints", cA: false, critical: true},
        {
            name: "keyUsage",
            digitalSignature: true,
            keyEncipherment: true,
            critical: true,
        },
        {
            name: "extKeyUsage",
            serverAuth: true,
        },
        {
            name: "subjectAltName",
            altNames: isIP(identity) === 0
                ? [{type: 2, value: identity}]
                : [{type: 7, ip: identity}],
        },
        {name: "subjectKeyIdentifier"},
        {name: "authorityKeyIdentifier", keyIdentifier: issuer.generateSubjectKeyIdentifier().getBytes()},
    ]);
    signCertificate(certificate, issuerKey);
    return certificate;
}

function signCertificate(certificate: forge.pki.Certificate, key: KeyObject): void {
    // Keep Forge's X.509 encoding and perform the RSA operation in OpenSSL.
    certificate.signatureOid = certificate.siginfo.algorithmOid = forge.pki.oids.sha256WithRSAEncryption;
    certificate.tbsCertificate = forge.pki.getTBSCertificate(certificate);
    const der = forge.asn1.toDer(certificate.tbsCertificate).getBytes();
    certificate.signature = sign("sha256", Buffer.from(der, "binary"), key).toString("binary");
}

function setValidity(certificate: forge.pki.Certificate): void {
    const now = Date.now();
    certificate.validity.notBefore = new Date(now - CERTIFICATE_CLOCK_SKEW_MILLISECONDS);
    certificate.validity.notAfter = new Date(now + CERTIFICATE_LIFETIME_MILLISECONDS);
}

function certificateSerial(): string {
    return `01${randomBytes(19).toString("hex")}`;
}

function normalizeIdentity(identity: string): string {
    if (isIP(identity) !== 0) return identity;
    const normalized = identity.toLowerCase().replace(/\.$/, "");
    if (
        normalized.length === 0
        || normalized.length > 253
        || normalized.split(".").some((label) => (
            label.length === 0
            || label.length > 63
            || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)
        ))
    ) {
        throw new Error("TLS gateway received an invalid certificate hostname");
    }
    return normalized;
}
