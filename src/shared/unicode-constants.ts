/** Unicode scalar and escape widths shared by SQL and regex parsers. */
export const maximumUnicodeCodePoint = 0x10ffff;
export const maximumUnicodeHexDigits = 6;
export const maximumBmpCodePoint = 0xffff;
export const supplementaryCodePointBase = 0x10000;
export const supplementaryCodePointUtf16Length = 2;
export const unicodeCodePoint = Object.freeze({
  backspace: 0x08,
  horizontalTab: 0x09,
  lineFeed: 0x0a,
  verticalTab: 0x0b,
  formFeed: 0x0c,
  carriageReturn: 0x0d,
  bell: 0x07,
  escape: 0x1b,
  space: 0x20,
  underscore: 0x5f,
  digitStart: 0x30,
  digitEnd: 0x39,
  uppercaseStart: 0x41,
  uppercaseEnd: 0x5a,
  lowercaseStart: 0x61,
  lowercaseEnd: 0x7a,
  asciiCaseOffset: 0x20,
  noBreakSpace: 0x00a0,
  oghamSpace: 0x1680,
  mongolianVowelSeparator: 0x180e,
  generalPunctuationSpaceStart: 0x2000,
  generalPunctuationSpaceEnd: 0x200a,
  narrowNoBreakSpace: 0x202f,
  mediumMathematicalSpace: 0x205f,
  ideographicSpace: 0x3000,
  nextLine: 0x0085,
  lineSeparator: 0x2028,
  paragraphSeparator: 0x2029,
  rightSquareBracket: 0x5d,
});
export const asciiControlCodeModulus = 32;
export const unicodeEscapeDigits = 4;
export const extendedUnicodeEscapeDigits = 8;
export const unicodeEscapeSequenceLength = 6;
export const fixedHexEscapeDigits = 2;
export const octalEscapeLength = 3;
export const maximumOctalDigitsWithSmallLead = 3;
export const maximumOctalDigitsWithLargeLead = 2;
export const highSurrogateMinimum = 0xd800;
export const highSurrogateMaximum = 0xdbff;
export const lowSurrogateMinimum = 0xdc00;
export const lowSurrogateMaximum = 0xdfff;
