/**
 * Changes the role of ONE existing account of a school (e.g. promote the LMS account of the school's administrator).
 *
 *   npx tsx scripts/set-role.mts --project k26game1 --tenant demo-university --uid <uid> --role school_admin           # dry run
 *   npx tsx scripts/set-role.mts --project k26game1 --tenant demo-university --uid <uid> --role school_admin --apply
 *
 * Without --uid it lists the teachers and admins of the school, so the right account can be confirmed first.
 * Nothing is written without --apply. With --apply: profile + custom claims are updated, old sign-ins are revoked
 * (the person signs in again from the LMS) and an audit log entry is written.
 * school_admin = the account is put on the school's approved list (the same list as the platform page). The sign-in
 * claims stay "teacher": they are shared with Games 2 and 3, where the account must not become an administrator.
 * Requires Application Default Credentials with Firestore and Firebase Auth access to --project.
 */
import { parseArgs } from 'node:util';
import { FieldValue } from 'firebase-admin/firestore';
import { RoleSchema, type UserDoc } from '@ecs/shared';

const { values } = parseArgs({
  options: {
    project: { type: 'string' },
    tenant: { type: 'string' },
    uid: { type: 'string' },
    role: { type: 'string' },
    apply: { type: 'boolean', default: false },
  },
});
const role = RoleSchema.exclude(['platform_admin']).safeParse(values.role);
if (!values.project || !values.tenant || (values.uid && !role.success)) {
  console.error('Usage: --project <id> --tenant <id> [--uid <uid> --role student|teacher|school_admin [--apply]]');
  process.exit(1);
}
process.env.GCP_PROJECT_ID = values.project;

const { loadConfig } = await import('../apps/api/src/config.js');
const { createDeps } = await import('../apps/api/src/deps.js');
const { paths } = await import('../apps/api/src/paths.js');

const deps = createDeps(loadConfig({ env: 'development', aiProvider: 'fake', speechProvider: 'fake', ttsProvider: 'fake', blobStore: 'memory' }));
const p = paths(deps.db);
if (!(await p.tenant(values.tenant).get()).exists) {
  console.error(`School ${values.tenant} does not exist in ${values.project}`);
  process.exit(1);
}

if (!values.uid) {
  const snap = await p.users(values.tenant).where('role', 'in', ['teacher', 'school_admin']).get();
  console.log(`Teachers and admins of ${values.tenant}:`);
  for (const d of snap.docs) {
    const u = d.data() as UserDoc;
    console.log(`  ${d.id}  ${u.role}  ${u.displayName}  ${u.email}  created ${u.createdAt}`);
  }
  process.exit(0);
}

const newRole = role.data!;
const user = (await p.user(values.tenant, values.uid).get()).data() as UserDoc | undefined;
if (!user) {
  console.error(`Account ${values.uid} does not belong to ${values.tenant}`);
  process.exit(1);
}
const account = await deps.auth.getUser(values.uid);
const admin = newRole === 'school_admin';
if (admin && !['teacher', 'school_admin'].includes(String(account.customClaims?.role))) {
  console.error('Only a teacher of the school can become its administrator: open the game from the LMS as a teacher first.');
  process.exit(1);
}
if (account.customClaims?.tenantId !== values.tenant) {
  console.error(`The sign-in of ${values.uid} points to another school (${String(account.customClaims?.tenantId)}): nothing changed`);
  process.exit(1);
}
console.log(`${user.displayName} <${user.email}>: ${user.role} -> ${newRole} in ${values.tenant}`);
if (!values.apply) {
  console.log('Dry run: nothing changed. Add --apply to make the change.');
  process.exit(0);
}
await p.tenant(values.tenant).update({ adminUids: admin ? FieldValue.arrayUnion(values.uid) : FieldValue.arrayRemove(values.uid) });
await p.user(values.tenant, values.uid).update({ role: newRole });
if (!admin) await deps.auth.setCustomUserClaims(values.uid, { ...account.customClaims, role: newRole });
await deps.auth.revokeRefreshTokens(values.uid);
await p.auditLogs(values.tenant).add({
  at: new Date().toISOString(),
  actorUid: 'script:set-role',
  actorEmail: '',
  actorRole: null,
  action: 'user.set_role',
  target: values.uid,
  details: { from: user.role, to: newRole },
});
console.log('Done. The person must sign in again (open the game from the LMS).');
process.exit(0);
