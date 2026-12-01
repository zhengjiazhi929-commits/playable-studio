// Older plans used "prop" for some people. Keep the fallback narrow so that a
// recruiting tile, customer chair or character portrait remains a regular prop.
const characterKinds = new Set(['character', 'human', 'humanoid', 'person', 'npc', 'avatar', 'player', 'employee', 'customer', 'staff']);
const characterName = /^(?:主角(?:\s*[A-Za-z]+)?|人物|角色|客人|顾客|售卖(?:店)?员|清洁(?:店)?员|店员|收银员|服务员|员工|Lea|player|protagonist|customer|cashier|cleaner|waiter|waitress|sales(?:person|\s+clerk)|shop\s+assistant|employee)$/iu;
export function isCharacterAsset(asset) {
  if (!asset) return false;
  const kind = String(asset.kind ?? '').toLowerCase();
  return characterKinds.has(kind) || ((!kind || kind === 'prop') && characterName.test(String(asset.name ?? '').trim()));
}
