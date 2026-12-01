/**
 * Makes ONE existing account the platform administrator (owner): sets each school's limits, sees every school's cost.
 *
 *   npx tsx scripts/set-platform-admin.mts --project k26game1 --email you@example.com            # dry run
 *   npx tsx scripts/set-platform-admin.mts --project k26game1 --email you@example.com --apply
 *   npx tsx scripts/set-platform-admin.mts --project k26game1 --email you@example.com --remove --apply
 *
 * No account and no password is created here: sign in once on the game's login page first (e.g. with Google).
 * Use an account that belongs to no school; an LMS account has no e-mail sign-in and is refused.
 * The role is stored in the sign-in claims, which Games 2 and 3 share: it is platform administrator there as well.
 * Requires Application Default Credentials with Firestore and Firebase Auth access to --project.
 */
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { project: { type: 'string' }, email: { type: 'string' }, remove: { type: 'boolean', default: false }, apply: { type: 'boolean', default: false } } });
if (!values.project || !values.email) {
  console.error('Usage: --project <id> --email <e-mail> [--remove] [--apply]');
  process.exit(1);
}
process.env.GCP_PROJECT_ID = values.project;

const { loadConfig } = await import('../apps/api/src/config.js');
const { createDeps } = await import('../apps/api/src/deps.js');
const { paths } = await import('../apps/api/src/paths.js');

const deps = createDeps(loadConfig({ env: 'development', aiProvider: 'fake', speechProvider: 'fake', ttsProvider: 'fake', blobStore: 'memory' }));
const account = await deps.auth.getUserByEmail(values.email).catch(() => null);
if (!account) {
  console.error(`No account with this e-mail in ${values.project}. Sign in once on the login page, then run this again.`);
  process.exit(1);
}
if (account.customClaims?.tenantId) {
  console.error(`This account belongs to school ${String(account.customClaims.tenantId)}: use a separate account.`);
  process.exit(1);
}
if (!account.emailVerified) {
  console.error('The e-mail address of this account is not verified. Sign in with Google or verify the address first.');
  process.exit(1);
}
console.log(`${values.email} (${account.uid}): ${String(account.customClaims?.role ?? 'no role')} -> ${values.remove ? 'no role' : 'platform_admin'} in ${values.project}`);
if (!values.apply) {
  console.log('Dry run: nothing changed. Add --apply to make the change.');
  process.exit(0);
}
await deps.auth.setCustomUserClaims(account.uid, values.remove ? null : { role: 'platform_admin' });
await deps.auth.revokeRefreshTokens(account.uid);
await paths(deps.db).platformAudit().add({
  at: new Date().toISOString(),
  actorUid: 'script:set-platform-admin',
  actorEmail: '',
  actorRole: null,
  action: values.remove ? 'platform.admin_remove' : 'platform.admin_add',
  target: account.uid,
  details: {},
});
console.log('Done. Sign in again for the change to take effect.');
process.exit(0);
