const { reconcileFootnotes } = require('./reconcile-footnotes');

//RTF -> delta. Written for Scrivener, which keeps every document, and every document's notes, as an
//RTF file (see scrivener-import.js), but nothing here is Scrivener-only except the handful of
//Scrivener markers called out below. Pure string work - no DOM, no platform, no Quill - so it is
//tested the way html-import.js is, with literal RTF in and literal ops out.
//
//What a chapter can hold is render.js's format list, so the mapping is short:
//
//  \b \i \ul (and its variants) \strike    bold, italic, underline, strike
//  \qc \qr \qj                             align (a mostly-justified document drops it - see below)
//  {\listtext} / {\pntext} paragraphs      list: bullet|ordered, indent from \ilvl
//  \outlinelevel, "Heading N" styles       header 1..4
//  a "Quote"/"Block Quote" style           blockquote
//  {\footnote} and Scrivener 3's \Scrv_fn  footnote markers and bodies
//  \trowd ... \cell ... \row               one paragraph of markdown pipe syntax per row, as
//                                          html-import.js does for <table>
//
//Inline annotations and comments are not dropped: their text comes back in `annotations`, as
//{ kind: 'annotation'|'comment', anchor, text }, for the caller to put in the chapter's notes.
//`options.comments` is the comment text a field's "scrivcmt://ID" points at, keyed by ID, as
//{ delta, footnote } - a comment Scrivener calls a footnote becomes a real one.
//
//Everything else either has no home in a chapter and is dropped, or is text that is kept without
//what was around it. Each kind is counted in `stats`, so the importer can tell the writer what did
//not survive rather than leaving them to discover it - fonts, sizes, spacing and colour are not
//counted, since every RTF file carries them and "your fonts were dropped" would be on every report.

//Groups whose text is never part of the document. A destination marked \* that is not handled
//below is skipped too, which is what the RTF spec asks of a reader that does not know it.
const SKIPPED_DESTINATIONS = {
  info: true, header: true, headerl: true, headerr: true, headerf: true,
  footer: true, footerl: true, footerr: true, footerf: true, listtable: true,
  listoverridetable: true, pn: true, xmlnstbl: true, rsidtbl: true, generator: true,
  themedata: true, colorschememapping: true, latentstyles: true, datastore: true,
  atnid: true, atnauthor: true, atndate: true, atnref: true, atnicn: true, atntime: true,
  atrfstart: true, atrfend: true, bkmkstart: true, bkmkend: true, nonshppict: true,
  shpinst: true, objdata: true, result: true, txe: true, xe: true, tc: true, revtbl: true,
  filetbl: true, pgdsctbl: true, mmathPr: true, expandedcolortbl: true
};

//Pictures, embedded objects, drawn shapes and Cocoa's attached files: skipped whole, and counted.
const IMAGE_DESTINATIONS = { pict: true, NeXTGraphic: true };
const OBJECT_DESTINATIONS = { object: true, shp: true };

const UNDERLINE_WORDS = {
  ul: true, uld: true, uldash: true, uldashd: true, uldashdd: true, uldb: true, ulhwave: true,
  ulldash: true, ulth: true, ulthd: true, ulthdash: true, ulthdashd: true, ulthdashdd: true,
  ulthldash: true, ululdbwave: true, ulw: true, ulwave: true
};

const SYMBOLS = {
  emdash: '—', endash: '–', emspace: ' ', enspace: ' ', qmspace: ' ',
  bullet: '•', lquote: '‘', rquote: '’', ldblquote: '“', rdblquote: '”',
  zwj: '', zwnj: '', zwbo: '', zwnbo: '', ltrmark: '', rtlmark: ''
};

//\fcharset values to the code page their \'hh bytes are in. 0 and 1 mean "the document's own code
//page" (\ansicpg), which is what an absent entry falls back to.
const CHARSET_CODEPAGES = {
  77: 10000, 128: 932, 129: 949, 134: 936, 136: 950, 161: 1253, 162: 1254, 163: 1258,
  177: 1255, 178: 1256, 186: 1257, 204: 1251, 222: 874, 238: 1250
};

//Scrivener 3 writes its paragraph and character styles into the text itself, as "<$Scr_Ps::0>" at
//the start of a styled run and "<!$Scr_Ps::0>" at its end. They are markup, not prose.
const SCRIVENER_STYLE_MARKER = /<!?\$Scr_[A-Za-z]+::[^>]*>/g;

const DEFAULT_CODEPAGE = 1252;

function convertRtfToDelta(rtf, options){
  var opts = options || {};
  var text = typeof rtf === 'string' ? rtf : '';

  //A Scrivener synopsis is plain text, and an RTF reader handed one should not lose it.
  if(!/^\s*\{\\rtf/.test(text))
    return plainTextResult(text);

  var parser = createParser(opts);
  parse(text, parser);
  return finish(parser);
}

function plainTextResult(text){
  var ops = [];
  var lines = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n');

  lines.forEach(function(line){
    if(line !== '')
      ops.push({ insert: line });
    ops.push({ insert: '\n' });
  });

  return { delta: { ops: coalesce(ops) }, annotations: [], stats: emptyStats() };
}

function emptyStats(){
  return {
    images: 0, objects: 0, tables: 0, links: 0, comments: 0, annotations: 0, highlights: 0,
    scripts: 0, footnotes: 0
  };
}

function createParser(opts){
  var main = createSink();

  return {
    comments: opts.comments || {},
    codepage: DEFAULT_CODEPAGE,
    defaultFont: 0,
    fonts: {},
    styles: {},
    state: initialState(),
    stack: [],
    sinks: [main],
    main: main,
    footnotes: [],
    footnoteCount: 0,
    colors: [],
    annotations: [],
    stats: emptyStats(),
    bytes: [],
    pendingSkip: 0
  };
}

//A sink is somewhere paragraphs are being collected: the document, one footnote's body, or one
//annotation's text. Footnotes and annotations sit in the middle of a paragraph of the document, so
//each gets a sink of its own rather than interrupting the one they interrupt.
function createSink(){
  return { ops: [], runs: [], listText: null, cells: [], inTable: false, stripLeadingEquals: false, gated: false };
}

function initialState(){
  return {
    dest: null,
    starred: false,
    bold: false, italic: false, underline: false, strike: false, hidden: false,
    script: false, highlight: false,
    font: 0,
    uc: 1,
    link: false,
    field: null,
    fieldOwner: false,
    commentId: null,
    sinkOwner: null,
    sinkKind: null,
    afterAttachment: false,
    styleId: null,
    fontId: null,
    para: initialPara()
  };
}

function initialPara(){
  return { align: null, ilvl: 0, style: 0, outline: null, intbl: false };
}

function copyState(state){
  var copy = Object.assign({}, state);
  copy.para = Object.assign({}, state.para);
  //The flags below belong to the group that set them: a child group inherits what they mean (it
  //is still inside the field, the footnote, the annotation) but not the job of closing them.
  copy.starred = false;
  copy.fieldOwner = false;
  copy.sinkOwner = null;
  copy.afterAttachment = false;
  copy.attachment = false;
  return copy;
}

function currentSink(parser){
  return parser.sinks[parser.sinks.length - 1];
}

function parse(text, parser){
  var i = 0;
  var length = text.length;

  while(i < length){
    var ch = text[i];

    if(ch === '{'){
      flushBytes(parser);
      parser.pendingSkip = 0;
      parser.stack.push(parser.state);
      parser.state = copyState(parser.state);
      i++;
    }
    else if(ch === '}'){
      flushBytes(parser);
      parser.pendingSkip = 0;
      closeGroup(parser);
      i++;
    }
    else if(ch === '\\'){
      i = readControl(text, i, parser);
    }
    //A raw line break in RTF source is formatting, not content - a paragraph is \par.
    else if(ch === '\r' || ch === '\n'){
      i++;
    }
    else {
      flushBytes(parser);
      if(parser.pendingSkip > 0)
        parser.pendingSkip--;
      else
        emitText(parser, ch);
      i++;
    }
  }

  flushBytes(parser);
}

function readControl(text, i, parser){
  var next = text[i + 1];

  if(next === undefined)
    return i + 1;

  if(next === '\''){
    var hex = text.substr(i + 2, 2);
    if(parser.pendingSkip > 0)
      parser.pendingSkip--;
    else if(/^[0-9a-fA-F]{2}$/.test(hex))
      parser.bytes.push(parseInt(hex, 16));
    return i + 4;
  }

  flushBytes(parser);

  if(/[a-zA-Z]/.test(next)){
    var j = i + 1;
    while(j < text.length && /[a-zA-Z]/.test(text[j]))
      j++;
    var word = text.slice(i + 1, j);

    //Scrivener 3's own markers (\Scrv_annot, \end_Scrv_fn) are not legal control words - those are
    //letters only - so a strict reader would stop at the underscore and print the rest as text.
    if(text[j] === '_' && /^(Scrv|end)$/.test(word)){
      while(j < text.length && /[a-zA-Z_]/.test(text[j]))
        j++;
      word = text.slice(i + 1, j);
    }

    var param = null;
    var paramMatch = /^-?\d+/.exec(text.slice(j, j + 12));
    if(paramMatch){
      param = parseInt(paramMatch[0], 10);
      j += paramMatch[0].length;
    }

    if(text[j] === ' ')
      j++;

    if(parser.pendingSkip > 0 && word !== 'u' && word !== 'bin'){
      parser.pendingSkip--;
      return j;
    }

    controlWord(parser, word, param);
    return j;
  }

  //Cocoa RTF, which Scrivener for Mac writes, ends every paragraph with a backslash and a newline.
  if(next === '\n' || next === '\r'){
    endParagraph(parser);
    return next === '\r' && text[i + 2] === '\n' ? i + 3 : i + 2;
  }

  if(next === '*'){
    parser.state.starred = true;
    return i + 2;
  }

  if(parser.pendingSkip > 0){
    parser.pendingSkip--;
    return i + 2;
  }

  if(next === '{' || next === '}' || next === '\\')
    emitText(parser, next);
  else if(next === '~')
    emitText(parser, ' ');
  else if(next === '_')
    emitText(parser, '-');
  //"\-" is an optional hyphen and "\|", "\:" are formula/index marks - none of them is text.

  return i + 2;
}

function controlWord(parser, word, param){
  var state = parser.state;
  var on = param !== 0;

  //A destination is decided by the first control word of its group. Everything inside one being
  //skipped is ignored outright, whatever it says.
  if(state.dest === 'skip')
    return;

  if(state.dest === 'fonttbl'){
    if(word === 'f')
      state.fontId = param;
    else if(word === 'fcharset' && state.fontId != null)
      parser.fonts[state.fontId] = param;
    return;
  }

  if(state.dest === 'colortbl'){
    if(word === 'red' || word === 'green' || word === 'blue'){
      var color = parser.colors[parser.colors.length - 1];
      if(!color || color.done)
        parser.colors.push(color = { red: 0, green: 0, blue: 0, done: false });
      color[word] = param;
    }
    return;
  }

  if(state.dest === 'stylesheet'){
    if(word === 's')
      state.styleId = param;
    else if(state.starred || SKIPPED_DESTINATIONS[word])
      state.dest = 'skip';
    return;
  }

  switch(word){
    case 'rtf': return;
    case 'ansicpg': parser.codepage = param; return;
    case 'mac': parser.codepage = 10000; return;
    case 'deff': parser.defaultFont = param; state.font = param; return;
    case 'fonttbl': state.dest = 'fonttbl'; return;
    case 'colortbl': state.dest = 'colortbl'; parser.colors = []; return;
    //Word's picture-with-fallback: the picture is inside, and is counted when its \pict is reached.
    case 'shppict': return;
    case 'stylesheet': state.dest = 'stylesheet'; parser.styleName = ''; return;

    case 'par': case 'sect': case 'page': case 'line': case 'lbr':
      endParagraph(parser);
      return;
    case 'tab': emitText(parser, '\t'); return;
    case 'cell': case 'nestcell': endCell(parser); return;
    case 'row': case 'nestrow': endRow(parser); return;

    case 'u':
      var code = param < 0 ? param + 65536 : param;
      emitText(parser, String.fromCharCode(code));
      parser.pendingSkip = state.uc;
      return;
    case 'uc': state.uc = param == null ? 1 : param; return;

    case 'plain':
      state.bold = state.italic = state.underline = state.strike = false;
      state.hidden = state.script = state.highlight = false;
      state.font = parser.defaultFont;
      return;
    case 'b': state.bold = on; return;
    case 'i': state.italic = on; return;
    case 'strike': case 'striked': state.strike = on; return;
    case 'ulnone': state.underline = false; return;
    case 'super': case 'sub': state.script = true; return;
    case 'nosupersub': state.script = false; return;
    case 'up': case 'dn': state.script = param !== 0; return;
    case 'v': state.hidden = on; return;
    case 'highlight': case 'cb': case 'chcbpat': state.highlight = isHighlightColor(parser, param); return;
    case 'f': state.font = param; return;

    case 'pard': state.para = initialPara(); return;
    case 'qc': state.para.align = 'center'; return;
    case 'qr': state.para.align = 'right'; return;
    case 'qj': state.para.align = 'justify'; return;
    case 'ql': state.para.align = null; return;
    case 'ilvl': state.para.ilvl = param || 0; return;
    case 's': state.para.style = param; return;
    case 'outlinelevel': state.para.outline = param; return;
    case 'intbl': state.para.intbl = true; return;
    case 'itap': state.para.intbl = param > 0; return;

    case 'listtext': case 'pntext':
      state.dest = 'listtext';
      currentSink(parser).listText = currentSink(parser).listText || '';
      return;

    case 'field':
      state.field = { inst: '', anchor: '' };
      state.fieldOwner = true;
      return;
    case 'fldinst':
      state.dest = 'fldinst';
      return;
    case 'fldrslt':
      beginFieldResult(parser);
      return;

    case 'footnote':
      beginFootnote(parser);
      return;
    case 'Scrv_fn':
      beginFootnote(parser);
      currentSink(parser).stripLeadingEquals = true;
      return;

    case 'annotation':
      beginAnnotation(parser, false);
      return;
    case 'Scrv_annot':
      beginAnnotation(parser, true);
      return;
    //An inline annotation opens with its colour, then "\text=" and the annotation itself.
    case 'text':
      if(state.sinkKind === 'annotation'){
        var sink = currentSink(parser);
        sink.gated = false;
        sink.stripLeadingEquals = true;
      }
      return;
    case 'end_Scrv_fn': case 'end_Scrv_annot':
      return;
  }

  if(IMAGE_DESTINATIONS[word]){
    parser.stats.images++;
    state.dest = 'skip';
    if(word === 'NeXTGraphic')
      state.attachment = true;
    return;
  }

  if(OBJECT_DESTINATIONS[word]){
    parser.stats.objects++;
    state.dest = 'skip';
    return;
  }

  if(UNDERLINE_WORDS[word]){
    state.underline = on;
    return;
  }

  if(SYMBOLS[word] !== undefined){
    emitText(parser, SYMBOLS[word]);
    return;
  }

  if(state.starred || SKIPPED_DESTINATIONS[word])
    state.dest = 'skip';
}

function closeGroup(parser){
  var closing = parser.state;

  if(parser.stack.length === 0)
    return;

  parser.state = parser.stack.pop();

  if(closing.dest === 'stylesheet' && closing.styleId != null && parser.state.dest === 'stylesheet')
    parser.styles[closing.styleId] = parser.styleName.replace(/;\s*$/, '').trim();
  if(closing.dest === 'stylesheet' && parser.state.dest === 'stylesheet')
    parser.styleName = '';

  if(closing.sinkOwner)
    closeSink(parser, closing);

  if(closing.fieldOwner)
    endField(parser, closing.field);

  //Cocoa writes an attached picture as {{\NeXTGraphic name.png ...}¬}: the picture's group,
  //then a stand-in character for it in the group around it. With the picture gone, so is that.
  if(closing.attachment)
    parser.state.afterAttachment = true;
}

//A white background is what pasting from a web page leaves behind, not a highlight anyone chose.
function isHighlightColor(parser, index){
  if(!index)
    return false;
  var color = parser.colors[index];
  if(!color)
    return true;
  return !(color.auto || (color.red > 240 && color.green > 240 && color.blue > 240));
}

function flushBytes(parser){
  if(parser.bytes.length === 0)
    return;

  var bytes = parser.bytes;
  parser.bytes = [];
  emitText(parser, decodeBytes(bytes, codepageFor(parser)));
}

function codepageFor(parser){
  var charset = parser.fonts[parser.state.font];
  if(charset != null && CHARSET_CODEPAGES[charset])
    return CHARSET_CODEPAGES[charset];
  return parser.codepage || DEFAULT_CODEPAGE;
}

//Windows-1252's 0x80-0x9F, which is where it differs from Latin-1 - and where its curly quotes and
//dashes are, so nearly every byte an English manuscript escapes. Decoded here rather than by
//TextDecoder because Node's "windows-1252" decodes these as Latin-1's control characters, which
//would have the suite pass on different text from the app's.
const CP1252_HIGH = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008DŽ\u008F' +
  '\u0090‘’“”•–—˜™š›œ\u009DžŸ';

var decoders = {};

function decodeBytes(bytes, codepage){
  var label = codepageLabel(codepage);

  if(label === 'windows-1252'){
    return bytes.map(function(b){
      return b >= 0x80 && b <= 0x9F ? CP1252_HIGH[b - 0x80] : String.fromCharCode(b);
    }).join('');
  }

  try{
    if(!decoders[label])
      decoders[label] = new TextDecoder(label);
    return decoders[label].decode(new Uint8Array(bytes));
  }
  catch(err){
    //An encoding the runtime does not know: Latin-1 keeps every ASCII byte right and is wrong only
    //on the accented ones, which beats losing the text.
    return String.fromCharCode.apply(null, bytes);
  }
}

function codepageLabel(codepage){
  if(codepage === 932) return 'shift_jis';
  if(codepage === 936) return 'gbk';
  if(codepage === 949) return 'euc-kr';
  if(codepage === 950) return 'big5';
  if(codepage === 10000) return 'macintosh';
  if(codepage === 874 || (codepage >= 1250 && codepage <= 1258)) return 'windows-' + codepage;
  return 'windows-1252';
}

function emitText(parser, str){
  var state = parser.state;

  if(str === '')
    return;

  switch(state.dest){
    case 'skip': case 'fonttbl':
      return;
    //Each entry ends at its semicolon. One with no components before it is the "auto" colour,
    //which is always the first.
    case 'colortbl':
      if(str === ';'){
        var last = parser.colors[parser.colors.length - 1];
        if(last && !last.done)
          last.done = true;
        else
          parser.colors.push({ auto: true, done: true });
      }
      return;
    case 'stylesheet':
      parser.styleName = (parser.styleName || '') + str;
      return;
    case 'listtext':
      currentSink(parser).listText += str;
      return;
    case 'fldinst':
      if(state.field)
        state.field.inst += str;
      return;
  }

  if(state.hidden)
    return;

  if(state.afterAttachment){
    state.afterAttachment = false;
    if(str === '¬' || str === '￼')
      return;
  }

  var sink = currentSink(parser);

  if(sink.gated)
    return;

  if(sink.stripLeadingEquals){
    sink.stripLeadingEquals = false;
    if(str[0] === '=')
      str = str.slice(1);
    if(str === '')
      return;
  }

  if(state.commentId != null && state.field)
    state.field.anchor += str;

  var attributes = {};
  if(state.bold) attributes.bold = true;
  if(state.italic) attributes.italic = true;
  //A link's underline is how the link was drawn, not emphasis the writer chose - the same call
  //html-import.js makes for an <a>.
  if(state.underline && !state.link) attributes.underline = true;
  if(state.strike) attributes.strike = true;

  var last = sink.runs[sink.runs.length - 1];

  if(state.script && !(last && last.script))
    parser.stats.scripts++;
  if(state.highlight && !(last && last.highlight))
    parser.stats.highlights++;

  if(last && typeof last.insert === 'string' && sameAttributes(last.attributes, attributes) &&
      last.script === state.script && last.highlight === state.highlight)
    last.insert += str;
  else
    sink.runs.push({ insert: str, attributes: attributes, script: state.script, highlight: state.highlight });
}

function endParagraph(parser){
  var state = parser.state;
  if(state.dest != null && state.dest !== 'footnote')
    return;

  var sink = currentSink(parser);

  //Inside a table a paragraph break only separates lines of one cell, which the row's single line
  //has no way to show - so it becomes a space.
  if(state.para.intbl){
    sink.runs.push({ insert: ' ', attributes: {} });
    return;
  }

  writeParagraph(parser, sink, blockAttributes(parser, sink));
}

function writeParagraph(parser, sink, attributes){
  if(sink.inTable && !parser.state.para.intbl)
    sink.inTable = false;

  cleanRuns(sink.runs).forEach(function(run){
    var op = { insert: run.insert };
    if(run.attributes && Object.keys(run.attributes).length > 0)
      op.attributes = run.attributes;
    sink.ops.push(op);
  });

  var newline = { insert: '\n' };
  if(attributes && Object.keys(attributes).length > 0)
    newline.attributes = attributes;
  sink.ops.push(newline);

  sink.runs = [];
  sink.listText = null;
}

//Scrivener's style markers out, and the trailing spaces a paragraph's end always seems to collect.
function cleanRuns(runs){
  var cleaned = [];

  runs.forEach(function(run){
    if(typeof run.insert !== 'string'){
      cleaned.push(run);
      return;
    }
    var text = run.insert.replace(SCRIVENER_STYLE_MARKER, '');
    if(text !== '')
      cleaned.push({ insert: text, attributes: run.attributes });
  });

  for(var k = cleaned.length - 1; k >= 0; k--){
    if(typeof cleaned[k].insert !== 'string')
      break;
    cleaned[k] = { insert: cleaned[k].insert.replace(/ +$/, ''), attributes: cleaned[k].attributes };
    if(cleaned[k].insert !== '')
      break;
    cleaned.pop();
  }

  return cleaned;
}

function blockAttributes(parser, sink){
  var para = parser.state.para;
  var attributes = {};

  if(para.align)
    attributes.align = para.align;

  //The list marker is what says "list": \ls carries over from paragraph to paragraph until a \pard,
  //but every item writes its own {\listtext}. Its text is the visible number or bullet, and the
  //only clue to which kind of list this is.
  if(sink.listText != null){
    attributes.list = /^\s*[0-9a-zA-Z]{1,4}[.)]/.test(sink.listText) ? 'ordered' : 'bullet';
    if(para.ilvl > 0)
      attributes.indent = Math.min(para.ilvl, 8);
  }

  var styleName = (parser.styles[para.style] || '').toLowerCase();
  var heading = /^heading\s*(\d)/.exec(styleName);

  if(heading)
    attributes.header = Math.min(Math.max(parseInt(heading[1], 10), 1), 4);
  else if(styleName === 'title')
    attributes.header = 1;
  else if(para.outline != null && para.outline >= 0 && para.outline < 9)
    attributes.header = Math.min(para.outline + 1, 4);
  else if(/quot/.test(styleName))
    attributes.blockquote = true;

  if(attributes.header || attributes.blockquote)
    delete attributes.list;

  return attributes;
}

function endCell(parser){
  var sink = currentSink(parser);

  if(!sink.inTable){
    sink.inTable = true;
    parser.stats.tables++;
  }

  sink.cells.push(cleanRuns(sink.runs));
  sink.runs = [];
}

function endRow(parser){
  var sink = currentSink(parser);
  var cells = sink.cells;
  sink.cells = [];

  if(cells.length === 0)
    return;

  //A one-column table is layout, not data - pipes around every line would be noise. The same
  //rule as html-import.js's walkTable.
  if(cells.length === 1){
    sink.runs = cells[0];
    writeParagraph(parser, sink, {});
    sink.inTable = true;
    return;
  }

  var runs = [{ insert: '|', attributes: {} }];
  cells.forEach(function(cell){
    runs.push({ insert: ' ', attributes: {} });
    cell.forEach(function(run){ runs.push(run); });
    runs.push({ insert: ' |', attributes: {} });
  });

  sink.ops = sink.ops.concat(runs.filter(function(run){ return run.insert !== ''; }).map(function(run){
    var op = { insert: run.insert };
    if(run.attributes && Object.keys(run.attributes).length > 0)
      op.attributes = run.attributes;
    return op;
  }));
  sink.ops.push({ insert: '\n' });
  sink.runs = [];
  sink.listText = null;
}

//HYPERLINK "scrivcmt://ID" is how Scrivener anchors a comment to a stretch of text; any other
//HYPERLINK is a link, whose text stays and whose address goes, since a chapter has no links.
function beginFieldResult(parser){
  var state = parser.state;
  var field = state.field;
  state.dest = null;

  if(!field)
    return;

  var link = /HYPERLINK\s+"([^"]*)"/.exec(field.inst);
  if(!link)
    return;

  var comment = /^scrivcmt:\/\/(.+)$/i.exec(link[1]);
  if(comment){
    state.commentId = comment[1];
    field.commentId = comment[1];
    return;
  }

  state.link = true;
  parser.stats.links++;
}

function endField(parser, field){
  if(!field || field.commentId == null)
    return;

  var comment = parser.comments[field.commentId] || parser.comments[field.commentId.toUpperCase()];

  if(!comment){
    parser.stats.comments++;
    return;
  }

  if(comment.footnote){
    parser.footnotes.push({ n: appendFootnoteMarker(parser), ops: comment.delta.ops });
    parser.stats.footnotes++;
    return;
  }

  parser.annotations.push({ kind: 'comment', anchor: field.anchor.trim(), text: plainTextOf(comment.delta.ops).trim() });
  parser.stats.annotations++;
}

function beginFootnote(parser){
  var n = appendFootnoteMarker(parser);

  var sink = createSink();
  sink.footnoteNumber = n;
  parser.sinks.push(sink);
  parser.state.dest = 'footnote';
  parser.state.sinkOwner = sink;
  parser.state.sinkKind = 'footnote';
  parser.state.para = initialPara();
}

//Numbered in order of appearance. reconcileFootnotes renumbers them properly at the end, but a
//marker and its body have to agree on an id before then.
function appendFootnoteMarker(parser){
  parser.footnoteCount++;
  var n = String(parser.footnoteCount);
  parser.sinks[0].runs.push({ insert: { footnote: { n: n } } });
  return n;
}

function beginAnnotation(parser, gated){
  var sink = createSink();
  sink.gated = gated;
  parser.sinks.push(sink);
  parser.state.dest = null;
  parser.state.sinkOwner = sink;
  parser.state.sinkKind = 'annotation';
}

function closeSink(parser, closing){
  var sink = closing.sinkOwner;
  var index = parser.sinks.lastIndexOf(sink);
  if(index <= 0)
    return;

  if(sink.runs.length > 0)
    writeParagraph(parser, sink, {});

  parser.sinks.splice(index, 1);

  if(closing.sinkKind === 'footnote'){
    //Word and Scrivener both open a note's body with its own number mark and a space, and the mark
    //is gone - the space would be all that was left of it.
    var first = sink.ops[0];
    if(first && typeof first.insert === 'string' && first.insert !== '\n'){
      var trimmed = first.insert.replace(/^\s+/, '');
      if(trimmed === '')
        sink.ops.shift();
      else
        sink.ops[0] = withAttributes(trimmed, first.attributes);
    }
    parser.footnotes.push({ n: sink.footnoteNumber, ops: sink.ops });
    parser.stats.footnotes++;
    return;
  }

  var text = plainTextOf(sink.ops).trim();
  if(text !== ''){
    parser.annotations.push({ kind: 'annotation', anchor: '', text: text });
    parser.stats.annotations++;
  }
}

function finish(parser){
  var main = parser.main;

  if(main.cells.length > 0)
    endRow(parser);
  if(main.runs.length > 0)
    writeParagraph(parser, main, blockAttributes(parser, main));

  var ops = trimTrailingBlankLines(main.ops);
  ops = dropMajorityJustify(ops);

  if(parser.footnotes.length > 0){
    parser.footnotes.forEach(function(footnote){
      var first = true;
      var bodyOps = trimTrailingBlankLines(footnote.ops);
      if(bodyOps.length === 0)
        bodyOps = [{ insert: '\n' }];
      bodyOps.forEach(function(op){
        if(op.insert !== '\n'){
          ops.push(op);
          return;
        }
        var attributes = Object.assign({}, op.attributes || {}, { footnoteBody: footnote.n });
        if(!first)
          attributes.footnoteBodyCont = true;
        first = false;
        ops.push({ insert: '\n', attributes: attributes });
      });
    });
    ops = reconcileFootnotes({ ops: ops }).ops;
  }

  if(ops.length === 0)
    ops = [{ insert: '\n' }];

  return { delta: { ops: coalesce(ops) }, annotations: parser.annotations, stats: parser.stats };
}

function trimTrailingBlankLines(ops){
  var trimmed = ops.slice();

  while(trimmed.length > 1 && trimmed[trimmed.length - 1].insert === '\n' && !trimmed[trimmed.length - 1].attributes &&
      trimmed[trimmed.length - 2].insert === '\n')
    trimmed.pop();

  if(trimmed.length === 1 && trimmed[0].insert === '\n' && !trimmed[0].attributes)
    return [];

  return trimmed;
}

//A manuscript set justified throughout is a page-layout choice, not something the writer did to
//these particular paragraphs - html-import.js's body-alignment trap, in RTF's terms, where there is
//no <body> to read it off. So justify is kept only where it is the exception.
function dropMajorityJustify(ops){
  var lines = 0;
  var justified = 0;
  var hasContent = false;

  //A blank line carries whatever alignment was last set and says nothing about it, so only lines
  //with text in them are counted.
  ops.forEach(function(op){
    if(op.insert !== '\n'){
      hasContent = true;
      return;
    }
    if(hasContent){
      lines++;
      if(op.attributes && op.attributes.align === 'justify')
        justified++;
    }
    hasContent = false;
  });

  if(justified === 0 || justified * 2 < lines)
    return ops;

  return ops.map(function(op){
    if(op.insert !== '\n' || !op.attributes || op.attributes.align !== 'justify')
      return op;
    var attributes = Object.assign({}, op.attributes);
    delete attributes.align;
    return Object.keys(attributes).length > 0 ? { insert: '\n', attributes: attributes } : { insert: '\n' };
  });
}

function plainTextOf(ops){
  return (ops || []).map(function(op){
    return typeof op.insert === 'string' ? op.insert : '';
  }).join('').replace(/\n+/g, ' ');
}

function coalesce(ops){
  var out = [];

  ops.forEach(function(op){
    var last = out[out.length - 1];
    if(last && typeof last.insert === 'string' && typeof op.insert === 'string' &&
        sameAttributes(last.attributes, op.attributes))
      out[out.length - 1] = withAttributes(last.insert + op.insert, last.attributes);
    else
      out.push(op);
  });

  return out;
}

function withAttributes(insert, attributes){
  return attributes && Object.keys(attributes).length > 0 ? { insert: insert, attributes: attributes } : { insert: insert };
}

function sameAttributes(a, b){
  var keysA = Object.keys(a || {});
  var keysB = Object.keys(b || {});
  if(keysA.length !== keysB.length)
    return false;
  return keysA.every(function(key){ return (b || {})[key] === a[key]; });
}

module.exports = {
  convertRtfToDelta,
  plainTextOf
};
