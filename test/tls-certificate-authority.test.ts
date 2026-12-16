import assert from "node:assert/strict";
import {createPrivateKey, X509Certificate} from "node:crypto";
import test from "node:test";
import {TlsCertificateAuthority} from "../src/policy/network/TlsCertificateAuthority.js";

test("concurrent TLS handshakes share a server key only inside one command", async () => {
    const first = await TlsCertificateAuthority.create();
    const second = await TlsCertificateAuthority.create();
    const root = new X509Certificate(first.certificatePem);
    const otherRoot = new X509Certificate(second.certificatePem);
    assert.ok(root.ca && root.verify(root.publicKey));
    assert.equal(root.publicKey.asymmetricKeyType, "rsa");
    assert.equal(root.publicKey.asymmetricKeyDetails?.modulusLength, 2048);
    assert.equal(root.publicKey.equals(otherRoot.publicKey), false);

    const [dns, alias, ip, other] = await Promise.all([
        first.serverCredentials("service.test"),
        first.serverCredentials("SERVICE.TEST."),
        first.serverCredentials("2001:db8::1"),
        second.serverCredentials("service.test"),
    ]);
    assert.equal(dns, alias);
    const leaf = new X509Certificate(dns.cert);
    assert.equal(leaf.ca, false);
    assert.ok(leaf.verify(root.publicKey));
    assert.equal(leaf.verify(otherRoot.publicKey), false);
    assert.ok(leaf.checkPrivateKey(createPrivateKey(dns.key)));
    assert.equal(leaf.publicKey.equals(root.publicKey), false);
    assert.equal(leaf.publicKey.asymmetricKeyDetails?.modulusLength, 2048);
    assert.equal(leaf.publicKey.equals(new X509Certificate(other.cert).publicKey), false);
    assert.equal(leaf.checkHost("service.test"), "service.test");
    assert.equal(leaf.checkHost("other.test"), undefined);
    const ipLeaf = new X509Certificate(ip.cert);
    assert.ok(ipLeaf.checkIP("2001:db8::1"));
    assert.ok(ipLeaf.publicKey.equals(leaf.publicKey));
    await assert.rejects(first.serverCredentials("*.test"), /invalid certificate hostname/);
});

test("evicted identities are reissued under the same command authority", async () => {
    const ca = await TlsCertificateAuthority.create();
    const first = await ca.serverCredentials("first.test");
    for (let i = 0; i < 256; i++) await ca.serverCredentials(`service-${i}.test`);
    const renewed = await ca.serverCredentials("first.test");
    const leaf = new X509Certificate(renewed.cert);
    assert.notEqual(leaf.serialNumber, new X509Certificate(first.cert).serialNumber);
    assert.ok(leaf.verify(new X509Certificate(ca.certificatePem).publicKey));
    assert.equal(leaf.checkHost("first.test"), "first.test");
});
