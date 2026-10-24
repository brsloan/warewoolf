const test = require('node:test');
const assert = require('node:assert');

const { convertRtfToDelta } = require('../src/components/controllers/rtf-import');

function ops(rtf, options){
  return convertRtfToDelta(rtf, options).delta.ops;
}

function textOf(result){
  return result.map(function(op){ return typeof op.insert === 'string' ? op.insert : '[fn]'; }).join('');
}

//The header every Scrivener-for-Windows document opens with - the project in docs used for these
//cases is a real Scrivener 1.9 one, and its files all start exactly like this.
const WIN_HEADER = '{\\rtf1\\ansi\\ansicpg1252\\uc1\\deff0\n' +
  '{\\fonttbl{\\f0\\fmodern\\fcharset0\\fprq2 CourierNewPSMT;}{\\f1\\fmodern\\fcharset0\\fprq2 LiberationSerif;}}\n' +
  '{\\colortbl;\\red0\\green0\\blue0;\\red255\\green255\\blue255;\\red255\\green255\\blue0;}\n' +
  '\\paperw12240\\paperh15840\\margl1800\\margr1800\\margt1440\\margb1440\\fet2\\ftnbj\\aenddoc\n';

function win(body){
  return WIN_HEADER + body + '}';
}

// --- text and inline formatting -----------------------------------------------------------------

test('paragraphs, italics and bold come through, and the font and colour tables do not', function(){
  assert.deepStrictEqual(ops(win('\\pard\\plain {\\f1\\fs24\\b0\\i0 One }{\\f1\\i1 two}{\\f1\\i0  three.}\n\\par\\plain {\\f1\\b1 Four}\n\\par }')), [
    { insert: 'One ' },
    { insert: 'two', attributes: { italic: true } },
    { insert: ' three.\n' },
    { insert: 'Four', attributes: { bold: true } },
    { insert: '\n' }
  ]);
});

test('\\u escapes are read and their fallback characters skipped, as \\uc says', function(){
  assert.strictEqual(textOf(ops(win('{\\f1 the Royal\\loch\\af1\\uc1\\u8217\\\'92s blades \\u8220\\\'93Hi\\u8221\\\'94}\\par'))),
    'the Royal’s blades “Hi”\n');
  assert.strictEqual(textOf(ops(win('{\\uc2 a\\u8212\\\'97\\\'97b}\\par'))), 'a—b\n');
});

test('\\\'hh bytes are decoded in the document\'s code page', function(){
  assert.strictEqual(textOf(ops(win('{caf\\\'e9 \\\'93quoted\\\'94}\\par'))), 'café “quoted”\n');
});

test('symbol words, tabs and escaped braces become their characters', function(){
  assert.strictEqual(textOf(ops(win('{\\tab a\\emdash b\\endash c \\{d\\} e\\~f\\-g}\\par'))), '\ta—b–c {d} e fg\n');
});

test('underline and strike, including the variants, and \\ulnone turning it off', function(){
  assert.deepStrictEqual(ops(win('{\\uldb x}{\\ul y\\ulnone  z}{\\strike s\\strike0 }\\par')), [
    { insert: 'xy', attributes: { underline: true } },
    { insert: ' z' },
    { insert: 's', attributes: { strike: true } },
    { insert: '\n' }
  ]);
});

test('\\plain resets character formatting but not the paragraph', function(){
  assert.deepStrictEqual(ops(win('\\pard\\qc {\\b\\i a}\\plain b\\par')), [
    { insert: 'a', attributes: { bold: true, italic: true } },
    { insert: 'b' },
    { insert: '\n', attributes: { align: 'center' } }
  ]);
});

test('hidden text is dropped', function(){
  assert.strictEqual(textOf(ops(win('{a{\\v secret}b}\\par'))), 'ab\n');
});

// --- paragraphs ---------------------------------------------------------------------------------

test('alignment carries from paragraph to paragraph until \\pard, as RTF says', function(){
  var result = ops(win('\\pard\\qc {Chapter 01}\\par {Title}\\par\\pard\\ql {\\tab Body}\\par'));
  assert.deepStrictEqual(result, [
    { insert: 'Chapter 01' }, { insert: '\n', attributes: { align: 'center' } },
    { insert: 'Title' }, { insert: '\n', attributes: { align: 'center' } },
    { insert: '\tBody\n' }
  ]);
});

test('a document justified throughout loses the justify; one justified paragraph keeps it', function(){
  var all = ops(win('\\pard\\qj {a}\\par {b}\\par {c}\\par'));
  assert.ok(all.every(function(op){ return !op.attributes; }));

  var one = ops(win('\\pard {a}\\par {b}\\par\\pard\\qj {c}\\par'));
  assert.deepStrictEqual(one[one.length - 1], { insert: '\n', attributes: { align: 'justify' } });
});

test('trailing blank paragraphs and trailing spaces are trimmed, blank lines inside are kept', function(){
  assert.deepStrictEqual(ops(win('{a  }\\par\\par {b}\\par\\par\\par')), [
    { insert: 'a\n\nb\n' }
  ]);
});

test('an empty document is one empty line', function(){
  assert.deepStrictEqual(ops(win('')), [{ insert: '\n' }]);
});

test('list items are read from their {\\listtext} markers, ordered or bullet, nested by \\ilvl', function(){
  var rtf = win('\\pard\\ls1\\ilvl0{\\listtext\t\\u9679\\\'3F\t}{one}\\par\\ilvl1{\\listtext\t\\u9679\\\'3F\t}{two}\\par' +
    '\\pard\\ls2{\\listtext 1.\t}{three}\\par\\pard {plain}\\par');
  assert.deepStrictEqual(ops(rtf), [
    { insert: 'one' }, { insert: '\n', attributes: { list: 'bullet' } },
    { insert: 'two' }, { insert: '\n', attributes: { list: 'bullet', indent: 1 } },
    { insert: 'three' }, { insert: '\n', attributes: { list: 'ordered' } },
    { insert: 'plain\n' }
  ]);
});

test('heading and quote styles from the stylesheet, and \\outlinelevel, become headers and blockquotes', function(){
  var rtf = '{\\rtf1\\ansi{\\fonttbl{\\f0 Times;}}{\\stylesheet{\\s0 Normal;}{\\s1 heading 2;}{\\s2 Block Quote;}{\\*\\cs10 Default;}}' +
    '\\pard\\s1 {Head}\\par\\pard\\s2 {Quoted}\\par\\pard\\outlinelevel0 {Top}\\par\\pard\\s0 {Body}\\par}';
  assert.deepStrictEqual(ops(rtf), [
    { insert: 'Head' }, { insert: '\n', attributes: { header: 2 } },
    { insert: 'Quoted' }, { insert: '\n', attributes: { blockquote: true } },
    { insert: 'Top' }, { insert: '\n', attributes: { header: 1 } },
    { insert: 'Body\n' }
  ]);
});

// --- Cocoa RTF, as Scrivener for Mac writes it --------------------------------------------------

test('Cocoa RTF: a backslash at the end of a line is a paragraph break, and the font table has no groups', function(){
  var rtf = '{\\rtf1\\ansi\\ansicpg1252\\cocoartf2639\n\\cocoatextscaling0\\cocoaplatform0' +
    '{\\fonttbl\\f0\\fnil\\fcharset0 Palatino-Roman;\\f1\\fnil\\fcharset0 Palatino-Italic;}\n' +
    '{\\colortbl;\\red255\\green255\\blue255;}\n{\\*\\expandedcolortbl;;}\n' +
    '\\pard\\tx360\\fi360\\sl264\\slmult1\\pardirnatural\\partightenfactor0\n\n' +
    '\\f0\\fs26 \\cf0 First paragraph with \n\\f1\\i italics\n\\f0\\i0  here.\\\nSecond \\uc0\\u8212  done.}';

  assert.deepStrictEqual(ops(rtf), [
    { insert: 'First paragraph with ' },
    { insert: 'italics', attributes: { italic: true } },
    { insert: ' here.\nSecond — done.\n' }
  ]);
});

test('Scrivener 3 style markers are not text', function(){
  assert.strictEqual(textOf(ops(win('{<$Scr_Ps::0>Styled<!$Scr_Ps::0> and <$Scr_Cs::1>char<!$Scr_Cs::1>}\\par'))), 'Styled and char\n');
});

test('an attached picture is dropped with its stand-in character, and counted', function(){
  var result = convertRtfToDelta('{\\rtf1\\ansi\\ansicpg1252\\cocoartf2639{\\fonttbl\\f0 Times;}\n' +
    'before {{\\NeXTGraphic pasted.png \\width2000 \\height1000 \\appleattachmentpadding0}\\\'ac} after\\\n}');
  assert.strictEqual(textOf(result.delta.ops), 'before  after\n');
  assert.strictEqual(result.stats.images, 1);
});

// --- what has no home here, counted ------------------------------------------------------------

test('pictures and objects are dropped and counted; a \\nonshppict fallback is not counted twice', function(){
  var result = convertRtfToDelta(win('{a{\\*\\shppict{\\pict\\pngblip 89504e47}}{\\*\\nonshppict{\\pict\\wmetafile8 0100}}b{\\object\\objemb{\\*\\objdata 01}{\\result c}}}\\par'));
  assert.strictEqual(textOf(result.delta.ops), 'ab\n');
  assert.strictEqual(result.stats.images, 1);
  assert.strictEqual(result.stats.objects, 1);
});

test('a link keeps its text and loses its address and the underline it was drawn with', function(){
  var result = convertRtfToDelta(win('{see\\~}{\\field{\\*\\fldinst HYPERLINK "https://en.wikipedia.org/wiki/Alluvial"}{\\fldrslt\\f0\\ul\\ulc0\\cf3 alluvial}}{ plains}\\par'));
  assert.deepStrictEqual(result.delta.ops, [{ insert: 'see alluvial plains\n' }]);
  assert.strictEqual(result.stats.links, 1);
});

test('a field that is not a link keeps its last computed text', function(){
  assert.strictEqual(textOf(ops(win('{Page {\\field{\\*\\fldinst PAGE}{\\fldrslt 4}}}\\par'))), 'Page 4\n');
});

test('highlighting is counted, a white background is not', function(){
  var result = convertRtfToDelta(win('{\\highlight3 marked}{ and }{\\cb2 pasted}\\par'));
  assert.strictEqual(textOf(result.delta.ops), 'marked and pasted\n');
  assert.strictEqual(result.stats.highlights, 1);
});

test('superscript and subscript keep their text and are counted once per run', function(){
  var result = convertRtfToDelta(win('{H{\\sub 2}O and x{\\super 2} and {\\super [}{\\super 15]}}\\par'));
  assert.strictEqual(textOf(result.delta.ops), 'H2O and x2 and [15]\n');
  assert.strictEqual(result.stats.scripts, 3);
});

test('a table becomes one pipe row per row, and a one-column table plain paragraphs', function(){
  var result = convertRtfToDelta(win('\\trowd\\cellx100\\cellx200\\pard\\intbl {\\b Unit}\\cell {Ratio}\\cell\\row' +
    '\\trowd\\cellx100\\cellx200\\pard\\intbl {finger}\\cell {1/30}\\cell\\row\\pard {after}\\par' +
    '\\trowd\\cellx100\\pard\\intbl {solo}\\cell\\row'));
  assert.deepStrictEqual(result.delta.ops, [
    { insert: '| ' }, { insert: 'Unit', attributes: { bold: true } }, { insert: ' | Ratio |\n| finger | 1/30 |\nafter\nsolo\n' }
  ]);
  assert.strictEqual(result.stats.tables, 2);
});

// --- footnotes, annotations, comments ------------------------------------------------------------

test('an RTF footnote becomes a marker where it was and a body at the end', function(){
  var result = convertRtfToDelta(win('{Text{\\super\\chftn}{\\footnote\\pard\\plain{\\super\\chftn} The {\\i note}.}more.}\\par{Next}\\par'));
  assert.deepStrictEqual(result.delta.ops, [
    { insert: 'Text' },
    { insert: { footnote: { n: '1' } } },
    { insert: 'more.\nNext\nThe ' },
    { insert: 'note', attributes: { italic: true } },
    { insert: '.' },
    { insert: '\n', attributes: { footnoteBody: '1' } }
  ]);
  assert.strictEqual(result.stats.footnotes, 1);
});

test('Scrivener 3 inline footnotes become footnotes, numbered in order', function(){
  var result = convertRtfToDelta(win('{One{\\Scrv_fn=first note\\end_Scrv_fn} two{\\Scrv_fn=second\\end_Scrv_fn}.}\\par'));
  var text = textOf(result.delta.ops);
  assert.strictEqual(text, 'One[fn] two[fn].\nfirst note\nsecond\n');
  var bodies = result.delta.ops.filter(function(op){ return op.attributes && op.attributes.footnoteBody; });
  assert.deepStrictEqual(bodies.map(function(op){ return op.attributes.footnoteBody; }), ['1', '2']);
});

test('Scrivener 3 inline annotations leave the text and come back to be put in the notes', function(){
  var result = convertRtfToDelta(win('{She left.{\\Scrv_annot \\color={\\R=0.2\\G=0.5\\B=1} \\text=Check the date\\end_Scrv_annot} Then}\\par'));
  assert.strictEqual(textOf(result.delta.ops), 'She left. Then\n');
  assert.deepStrictEqual(result.annotations, [{ kind: 'annotation', anchor: '', text: 'Check the date' }]);
});

test('a linked comment keeps its anchor text, and its own text comes back with it', function(){
  var comments = { 'ABC-1': { delta: { ops: [{ insert: 'Too slow?\n' }] }, footnote: false } };
  var result = convertRtfToDelta(win('{The {\\field{\\*\\fldinst{HYPERLINK "scrivcmt://ABC-1"}}{\\fldrslt long walk}} home.}\\par'), { comments: comments });
  assert.strictEqual(textOf(result.delta.ops), 'The long walk home.\n');
  assert.deepStrictEqual(result.annotations, [{ kind: 'comment', anchor: 'long walk', text: 'Too slow?' }]);
});

test('a linked comment Scrivener calls a footnote becomes one, after its anchor', function(){
  var comments = { 'FN-1': { delta: { ops: [{ insert: 'Source.\n' }] }, footnote: true } };
  var result = convertRtfToDelta(win('{A {\\field{\\*\\fldinst{HYPERLINK "scrivcmt://FN-1"}}{\\fldrslt claim}}.}\\par'), { comments: comments });
  assert.strictEqual(textOf(result.delta.ops), 'A claim[fn].\nSource.\n');
});

test('a comment whose text is missing keeps its anchor and is counted', function(){
  var result = convertRtfToDelta(win('{{\\field{\\*\\fldinst{HYPERLINK "scrivcmt://GONE"}}{\\fldrslt kept}}}\\par'));
  assert.strictEqual(textOf(result.delta.ops), 'kept\n');
  assert.strictEqual(result.stats.comments, 1);
  assert.deepStrictEqual(result.annotations, []);
});

test('Word-style {\\*\\annotation} comments come back as annotations, and their author is not text', function(){
  var result = convertRtfToDelta(win('{Text{\\*\\atnid BS}{\\*\\atnauthor Ben}\\chatn{\\*\\annotation{\\*\\atnref 1}\\pard Fix this}.}\\par'));
  assert.strictEqual(textOf(result.delta.ops), 'Text.\n');
  assert.deepStrictEqual(result.annotations, [{ kind: 'annotation', anchor: '', text: 'Fix this' }]);
});

// --- plain text --------------------------------------------------------------------------------

test('text that is not RTF at all is read as plain lines', function(){
  assert.deepStrictEqual(ops('Line one\r\nLine two\n'), [
    { insert: 'Line one\nLine two\n' }
  ]);
});
