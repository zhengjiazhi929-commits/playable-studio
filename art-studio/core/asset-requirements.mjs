const colors = {
  red: ['红色', '红', 'red'],
  blue: ['蓝色', '蓝', 'blue'],
  green: ['绿色', '绿', 'green'],
  black: ['黑色', '黑', 'black'],
  white: ['白色', '白', 'white'],
  yellow: ['黄色', '黄', 'yellow'],
  gray: ['灰色', '灰', 'gray', 'grey'],
  orange: ['橙色', '橙', 'orange'],
  purple: ['紫色', '紫', 'purple'],
  pink: ['粉色', '粉', 'pink'],
  brown: ['棕色', '棕', 'brown'],
  gold: ['金色', '金', 'gold'],
  silver: ['银色', '银', 'silver'],
};
const set = (items) => [...new Set(items.filter(Boolean))];
export const clean = (items) =>
  Array.isArray(items)
    ? set(
        items
          .slice(0, 20)
          .filter((s) => typeof s === 'string')
          .map((s) => s.trim().slice(0, 120)),
      )
    : [];

function colorList(items) {
  return set(
    items.map(
      (color) =>
        Object.entries(colors).find(([, names]) => names.includes(color.toLowerCase()))?.[0] || color,
    ),
  );
}
function textColors(text) {
  const positive = [],
    negative = [];
  for (const [key, [chinese, short, ...english]] of Object.entries(colors)) {
    const pattern =
      chinese +
      '|' +
      short +
      '(?=款|调|漆|釉|墙|柜台|烤箱|冰箱|餐桌|椅子)|\\b(?:' +
      english.join('|') +
      ')\\b';
    for (const match of text.matchAll(new RegExp(pattern, 'ig'))) {
      const prefix = text.slice(Math.max(0, match.index - 28), match.index);
      const excluded =
        /(?:禁用|禁止|不可|不要|不含|不能|不能用|不能是|不使用|避免|不能使用|绝不能|exclude|avoid|not|no)\s*(?:使用|采用|是|有|用)?\s*$/i.test(
          prefix,
        );
      (excluded ? negative : positive).push(key);
    }
  }
  return { colors: set(positive), excludedColors: set(negative) };
}
function statedUses(text) {
  const uses = [],
    excludedUses = [];
  for (const match of text.matchAll(
    /(?:仅用于|用途[：:]|用来|用于|for use in )\s*([^，,。；;、\n]{1,40})/gi,
  )) {
    const prefix = text.slice(Math.max(0, match.index - 25), match.index);
    const excluded = /(?:禁止|不可|不得|不能|不可被|不要|不宜|不适合|严禁|不|not)\s*$/i.test(prefix);
    (excluded ? excludedUses : uses).push(match[1].trim());
  }
  return { uses, excludedUses };
}

export function assetRequirements(input, text = '') {
  const declared = input && typeof input === 'object' ? input : {};
  const fromText = textColors(text);
  const purposes = statedUses(text);
  return {
    colors: set([...colorList(clean(declared.colors)), ...fromText.colors]),
    excludedColors: set([...colorList(clean(declared.excludedColors)), ...fromText.excludedColors]),
    uses: set([...clean(declared.uses), ...purposes.uses]),
    excludedUses: set([...clean(declared.excludedUses), ...purposes.excludedUses]),
    details: clean(declared.details),
  };
}

export function lacksAppearanceApproval(card) {
  return (
    !card?.approval &&
    (card?.source === 'generated' || (card?.source === 'fixture' && !card.id.startsWith('sample-')))
  );
}
