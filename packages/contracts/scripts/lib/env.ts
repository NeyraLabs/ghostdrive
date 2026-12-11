/**
 * A boolean environment flag, read the way an operator writes it. Only `1` used to count as on, so
 * DEPLOY_LOCAL=true silently meant "not local" and a rehearsal became a real deploy, and SUBMIT=true
 * left the keeper in dry run for ever. Accept the usual spellings and refuse anything else, so a
 * mistyped flag stops the script instead of quietly deciding the opposite of what was asked.
 */
export function envFlag(name: string): boolean {
  const raw = (process.env[name] ?? '').trim().toLowerCase();
  if (['', '0', 'false', 'no'].includes(raw)) return false;
  if (['1', 'true', 'yes'].includes(raw)) return true;
  console.error(`${name} must be 1/true/yes or 0/false/no (or unset), not "${process.env[name]}"`);
  process.exit(2);
}
