import {parseArgs} from "node:util";
import {migrateChildSessions} from "../src/sessions/MigrateChildSessions.js";

const {values, positionals} = parseArgs({options: {apply: {type: "boolean"}}, allowPositionals: true});
if (!positionals.length) {
    console.error("Usage: npm run migrate:child-sessions -- [--apply] <session-dir> [<session-dir> ...]");
    process.exitCode = 1;
} else {
    for (const directory of positionals) {
        for await (const {from, to, status} of migrateChildSessions(directory, values.apply === true)) {
            console.log(`${status}: ${JSON.stringify(from)} -> ${JSON.stringify(to)}`);
            if (status === "collision") process.exitCode = 1;
        }
    }
}
