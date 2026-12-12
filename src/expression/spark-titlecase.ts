const titlecaseLetters = new Map<string, string>([
  ['ǆ', 'ǅ'],
  ['ǉ', 'ǈ'],
  ['ǌ', 'ǋ'],
  ['ǳ', 'ǲ'],
  ['ᾀ', 'ᾈ'],
  ['ᾁ', 'ᾉ'],
  ['ᾂ', 'ᾊ'],
  ['ᾃ', 'ᾋ'],
  ['ᾄ', 'ᾌ'],
  ['ᾅ', 'ᾍ'],
  ['ᾆ', 'ᾎ'],
  ['ᾇ', 'ᾏ'],
  ['ᾐ', 'ᾘ'],
  ['ᾑ', 'ᾙ'],
  ['ᾒ', 'ᾚ'],
  ['ᾓ', 'ᾛ'],
  ['ᾔ', 'ᾜ'],
  ['ᾕ', 'ᾝ'],
  ['ᾖ', 'ᾞ'],
  ['ᾗ', 'ᾟ'],
  ['ᾠ', 'ᾨ'],
  ['ᾡ', 'ᾩ'],
  ['ᾢ', 'ᾪ'],
  ['ᾣ', 'ᾫ'],
  ['ᾤ', 'ᾬ'],
  ['ᾥ', 'ᾭ'],
  ['ᾦ', 'ᾮ'],
  ['ᾧ', 'ᾯ'],
  ['ᾳ', 'ᾼ'],
  ['ῃ', 'ῌ'],
  ['ῳ', 'ῼ'],
]);

export function titlecaseLetter(letter: string): string {
  const titlecase = titlecaseLetters.get(letter);
  if (titlecase) {return titlecase;}
  const uppercase = letter.toUpperCase();
  return [...uppercase].length === 1 ? uppercase : letter;
}
