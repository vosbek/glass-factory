// The map's type, as the browser sets it: the sizes compare.css gives the map's text, and each glyph's advance width
// in em, measured in Chromium with the map's own fonts (Geist 630 for titles, Geist 400 for relations, Geist Mono for
// keys), rounded up. The layout sizes every box from these, and the tests check the boxes against them.
// @anchor support: the map's type sizes and glyph advances the map layout and its tests measure text with

/** The px sizes compare.css sets the map's text at, at every width. */
export const MAP_TYPE = { title: 15, key: 12, verb: 12 } as const;

const TITLE: Record<string, number> = {"0":0.7,"1":0.44,"2":0.66,"3":0.65,"4":0.66,"5":0.67,"6":0.63,"7":0.55,"8":0.66,"9":0.63," ":0.24,"a":0.59,"b":0.64,"c":0.6,"d":0.64,"e":0.61,"f":0.45,"g":0.63,"h":0.61,"i":0.28,"j":0.33,"k":0.64,"l":0.31,"m":0.9,"n":0.61,"o":0.62,"p":0.64,"q":0.64,"r":0.42,"s":0.58,"t":0.44,"u":0.61,"v":0.6,"w":0.85,"x":0.65,"y":0.59,"z":0.58,"A":0.73,"B":0.71,"C":0.74,"D":0.72,"E":0.63,"F":0.61,"G":0.74,"H":0.73,"I":0.3,"J":0.63,"K":0.69,"L":0.6,"M":0.92,"N":0.76,"O":0.78,"P":0.68,"Q":0.77,"R":0.7,"S":0.68,"T":0.6,"U":0.71,"V":0.73,"W":1.01,"X":0.68,"Y":0.63,"Z":0.59,".":0.24,",":0.24,":":0.32,";":0.32,"-":0.43,"_":0.58,"/":0.52,"(":0.32,")":0.32,"§":0.6,"·":0.24,"→":0.81,"#":0.58,"?":0.59,"!":0.26,"&":0.7,"'":0.21};
const VERB: Record<string, number> = {"0":0.67,"1":0.39,"2":0.63,"3":0.62,"4":0.63,"5":0.64,"6":0.6,"7":0.53,"8":0.61,"9":0.6," ":0.26,"a":0.57,"b":0.61,"c":0.57,"d":0.61,"e":0.58,"f":0.41,"g":0.6,"h":0.59,"i":0.25,"j":0.27,"k":0.6,"l":0.28,"m":0.89,"n":0.59,"o":0.58,"p":0.61,"q":0.61,"r":0.39,"s":0.53,"t":0.4,"u":0.59,"v":0.55,"w":0.83,"x":0.6,"y":0.55,"z":0.55,"A":0.68,"B":0.69,"C":0.71,"D":0.7,"E":0.61,"F":0.6,"G":0.71,"H":0.72,"I":0.28,"J":0.61,"K":0.65,"L":0.59,"M":0.89,"N":0.75,"O":0.75,"P":0.66,"Q":0.74,"R":0.68,"S":0.65,"T":0.57,"U":0.7,"V":0.68,"W":0.96,"X":0.62,"Y":0.59,"Z":0.55,".":0.21,",":0.21,":":0.31,";":0.31,"-":0.43,"_":0.58,"/":0.49,"(":0.28,")":0.28,"§":0.57,"·":0.21,"→":0.81,"#":0.49,"?":0.58,"!":0.22,"&":0.63,"'":0.19};
/** Any glyph the tables do not hold is taken as wide as the widest lower-case letter. */
const WIDE = 0.92;

/** The width, in px, of `text` set as a map title, key or relation. */
export function textWidth(kind: keyof typeof MAP_TYPE, text: string): number {
  const size = MAP_TYPE[kind];
  let em = 0;
  for (const ch of text) em += kind === 'key' ? 0.6 : ((kind === 'title' ? TITLE : VERB)[ch] ?? WIDE);
  return em * size;
}
