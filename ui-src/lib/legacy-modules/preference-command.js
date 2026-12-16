/**
 * Bundled ES module migrated from legacy ui/preference-command.mjs.
 * @module ui-src/lib/legacy-modules/preference-command
 */
// Only an explicit slash command entered in the chat composer grants this write.
export function parsePreferenceCommand(input) {
  const value = input.trim();
  const command = /^\/记住(全局|项目)?(?=$|[\s：:])/.exec(value);
  if (!command) return null;
  const scopeWord = command[1];
  return {
    scope: scopeWord === '项目' ? 'project' : 'global',
    text: value.slice(command[0].length).replace(/^[\s：:]+/, '').trim(),
  };
}
