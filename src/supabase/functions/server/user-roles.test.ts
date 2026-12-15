import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { transformSync } from "esbuild";

const source = readFileSync(new URL("./index.tsx", import.meta.url), "utf8");

function section(start: string, end: string): string {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first);
  assert.ok(first !== -1 && last !== -1, `Missing server section: ${start}`);
  return source.slice(first, last);
}

const code = transformSync(
  [
    section("function getInitialRole(", "function getPublicContactEmail("),
    section("async function getUserRole(", "// Middleware to verify admin role"),
    section("// Update user role (admin only)", "// Delete user (admin only)"),
    "return { getUserRole, setUserRole, ensureUserRole, handler };",
  ].join("\n"),
  { loader: "ts", target: "es2022" },
).code;

function setup(initialRole?: string) {
  const profiles = new Map<string, { email: string; role: string }>();
  const email = "person@wastefull.org";
  if (initialRole) profiles.set("target", { email, role: initialRole });
  let writeError: Error | null = null;
  let readError: Error | null = null;
  const audits: unknown[] = [];
  const client = {
    auth: {
      admin: {
        async getUserById(id: string) {
          return {
            data: { user: id === "target" ? { id, email } : null },
            error: null,
          };
        },
      },
    },
    from(table: string) {
      assert.equal(table, "user_profiles");
      return {
        select() {
          return {
            eq(_column: string, id: string) {
              return {
                async maybeSingle() {
                  return { data: profiles.get(id) ?? null, error: readError };
                },
              };
            },
          };
        },
        async upsert(
          value: { id: string; email: string; role: string },
          options: { ignoreDuplicates?: boolean },
        ) {
          if (writeError) return { error: writeError };
          if (!value.email) return { error: new Error("email is required") };
          if (!options.ignoreDuplicates || !profiles.has(value.id)) {
            profiles.set(value.id, { email: value.email, role: value.role });
          }
          return { error: null };
        },
      };
    },
  };
  const helpers = new Function(
    "_roleClient",
    "verifyAuth",
    "verifyAdmin",
    "createAuditLog",
    "log",
    `let handler;
     const app = { put: (...args) => { handler = args.at(-1); } };
     ${code}`,
  )(
    () => client,
    () => {},
    () => {},
    async (entry: unknown) => audits.push(entry),
    { error() {} },
  );
  async function update(role: string, id = "target") {
    return helpers.handler({
      req: { param: () => id, json: async () => ({ role }) },
      get: () => "admin",
      json: (body: unknown, status = 200) => ({ body, status }),
    });
  }
  return {
    profiles,
    audits,
    helpers,
    update,
    failWrites: () => { writeError = new Error("write failed"); },
    failReads: () => { readError = new Error("read failed"); },
  };
}

test("admin demotion persists across subsequent role initialization", async () => {
  const { profiles, audits, helpers, update } = setup("staff");
  assert.equal((await update("user")).status, 200);
  assert.equal(profiles.get("target")?.role, "user");
  await helpers.ensureUserRole("target", "person@wastefull.org");
  assert.equal(await helpers.getUserRole("target"), "user");
  assert.equal(audits.length, 1);
});

test("missing profiles receive the initial role or an explicit admin role", async () => {
  const { helpers, update } = setup();
  await helpers.ensureUserRole("new-org", "new@wastefull.org");
  await helpers.ensureUserRole("new-user", "new@example.com");
  assert.equal(await helpers.getUserRole("new-org"), "staff");
  assert.equal(await helpers.getUserRole("new-user"), "user");
  assert.equal((await update("admin")).status, 200);
  assert.equal(await helpers.getUserRole("target"), "admin");
});

test("database failures do not report a successful role update", async () => {
  const write = setup("staff");
  write.failWrites();
  assert.equal((await write.update("user")).status, 500);
  assert.equal(write.profiles.get("target")?.role, "staff");
  assert.equal(write.audits.length, 0);
  await assert.rejects(write.helpers.ensureUserRole("new", "new@example.com"));

  const read = setup("staff");
  read.failReads();
  assert.equal((await read.update("user")).status, 500);
  assert.equal(read.audits.length, 0);
});
