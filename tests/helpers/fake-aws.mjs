// A stand-in for the AWS CLI. FAKE_AWS_FIXTURE names a JSON file: { profiles: [], "ec2 describe-vpcs": {...}, fail: { "<operation>": "message" } }.
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const data = JSON.parse(readFileSync(process.env.FAKE_AWS_FIXTURE, "utf8"));
if (args[0] === "configure") {
  process.stdout.write(data.profiles.join("\n") + "\n");
} else {
  const op = `${args[0]} ${args[1]}`;
  if (data.fail?.[op]) {
    process.stderr.write(data.fail[op]);
    process.exitCode = 254;
  } else {
    process.stdout.write(JSON.stringify(data[op] ?? {}));
  }
}
