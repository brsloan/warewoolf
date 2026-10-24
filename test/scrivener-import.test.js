const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { JSDOM } = require('jsdom');

//scrivener-import.js reads the binder with a bare `new DOMParser()`, as epub-import.js does - the
//renderer supplies it in the app, jsdom here.
global.DOMParser = new JSDOM().window.DOMParser;

const errorLog = require('../src/components/controllers/error-log');
const { createPlatform } = require('../src/components/controllers/platform');
const { createNodeBacking } = require('../src/components/controllers/platform-node');
const { installBridge, uninstallBridge } = require('./fake-bridge');

const scrivenerImportPath = require.resolve('../src/components/controllers/scrivener-import');
const importCtrlPath = require.resolve('../src/components/controllers/import');

function tempDir(){
  return fs.mkdtempSync(path.join(os.tmpdir(), 'warewoolf-scriv-'));
}

test.before(function(){
  errorLog.setPlatform(createPlatform(createNodeBacking({ paths: { userData: tempDir() } })));
  installBridge();
});
test.after(uninstallBridge);

//Fresh each time, so a test that mocks errorLog.logError has its mock seen by the destructure.
function freshScrivenerImport(){
  delete require.cache[scrivenerImportPath];
  delete require.cache[importCtrlPath];
  return require(scrivenerImportPath);
}

function importProject(target, options){
  var { importScrivener } = freshScrivenerImport();
  return new Promise(function(resolve){
    importScrivener(target, options || {}, resolve);
  });
}

function textOf(delta){
  return delta.ops.map(function(op){ return typeof op.insert === 'string' ? op.insert : '[fn]'; }).join('');
}

function rtf(body){
  return '{\\rtf1\\ansi\\ansicpg1252\\uc1\\deff0{\\fonttbl{\\f0 Times;}}{\\colortbl;\\red0\\green0\\blue0;}\n' + body + '}';
}

function write(file, contents){
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

function item(attrs, title, inner){
  var attrText = Object.keys(attrs).map(function(key){ return key + '="' + attrs[key] + '"'; }).join(' ');
  return '<BinderItem ' + attrText + '><Title>' + title + '</Title>' + (inner || '') + '</BinderItem>';
}

function children(){
  return '<Children>' + Array.prototype.join.call(arguments, '') + '</Children>';
}

const LABELLED = '<MetaData><LabelID>2</LabelID><IncludeInCompile>Yes</IncludeInCompile></MetaData>';

//A Scrivener 3 project, in the layout Scrivener 3 for Windows and Mac both write: one folder per
//document under Files/Data, named by its UUID. The shapes are the ones scrivener-import.js has to
//tell apart - a chapter folder of scenes, a part folder of chapter folders, a lone document - and
//one of everything the report should mention.
function makeScrivener3Project(){
  var dir = path.join(tempDir(), 'My Novel.scriv');
  var data = path.join(dir, 'Files', 'Data');

  write(path.join(dir, 'My Novel.scrivx'), '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<ScrivenerProject Version="2.0" Creator="SCRWIN-3.1.6.0">' +
    '<Binder>' + [
      item({ UUID: 'DRAFT', Type: 'DraftFolder' }, 'Manuscript', children(
        item({ UUID: 'CH1', Type: 'Folder' }, 'Chapter One', LABELLED + children(
          item({ UUID: 'S1', Type: 'Text' }, 'Arrival'),
          item({ UUID: 'S2', Type: 'Text' }, 'Departure'),
          item({ UUID: 'IMG1', Type: 'Image' }, 'Map')
        )),
        item({ UUID: 'CH2', Type: 'Text' }, 'Chapter Two'),
        item({ UUID: 'PART', Type: 'Folder' }, 'Part Two', children(
          item({ UUID: 'CH3', Type: 'Folder' }, 'Chapter Three', children(
            item({ UUID: 'S3', Type: 'Text' }, 'Alone'),
            item({ UUID: 'S4', Type: 'Text' }, 'Together')
          ))
        ))
      )),
      item({ UUID: 'RESEARCH', Type: 'ResearchFolder' }, 'Research', children(
        item({ UUID: 'R1', Type: 'Text' }, 'Places'),
        item({ UUID: 'R2', Type: 'PDF' }, 'Paper'),
        item({ UUID: 'R3', Type: 'Image' }, 'Photo'),
        item({ UUID: 'R4', Type: 'Text' }, 'Empty Note')
      )),
      item({ UUID: 'TRASH', Type: 'TrashFolder' }, 'Trash', children(
        item({ UUID: 'T1', Type: 'Text' }, 'Cut Scene')
      ))
    ].join('') + '</Binder>' +
    '<ProjectProperties><ProjectTitle>The Long Walk</ProjectTitle><FullName>A. Writer</FullName></ProjectProperties>' +
    '</ScrivenerProject>');

  write(path.join(data, 'CH1', 'synopsis.txt'), 'She arrives,\nand leaves.');
  write(path.join(data, 'S1', 'content.rtf'), rtf('\\pard {She came {\\i home}.}\\par'));
  write(path.join(data, 'S1', 'synopsis.txt'), 'Arrives');
  write(path.join(data, 'S1', 'notes.rtf'), rtf('\\pard {Check the train times.}\\par'));
  write(path.join(data, 'S2', 'content.rtf'), rtf('\\pard {She left.{\\Scrv_fn=On foot.\\end_Scrv_fn} ' +
    '{\\Scrv_annot \\color={\\R=0.2\\G=0.5\\B=1} \\text=Too abrupt?\\end_Scrv_annot}}\\par'));
  write(path.join(data, 'S2', 'synopsis.txt'), 'Leaves');

  write(path.join(data, 'CH2', 'content.rtf'), rtf('\\pard {The {\\field{\\*\\fldinst{HYPERLINK "scrivcmt://C-1"}}{\\fldrslt long walk}} ' +
    'home{\\field{\\*\\fldinst{HYPERLINK "scrivcmt://F-1"}}{\\fldrslt .}} {\\highlight1 x} {\\cf0 {\\field{\\*\\fldinst HYPERLINK "https://example.com"}{\\fldrslt link}}}}\\par'));
  write(path.join(data, 'CH2', 'content.comments'), '<?xml version="1.0" encoding="UTF-8"?>\n<Comments Version="1.0">' +
    '<Comment ID="C-1" Footnote="No"><![CDATA[' + rtf('\\pard {Too slow?}\\par') + ']]></Comment>' +
    '<Comment ID="F-1" Footnote="Yes"><![CDATA[' + rtf('\\pard {A linked note.}\\par') + ']]></Comment>' +
    '</Comments>');
  write(path.join(data, 'CH2', 'synopsis.txt'), 'The walk');

  write(path.join(data, 'S3', 'content.rtf'), rtf('\\pard {Alone.}\\par'));
  write(path.join(data, 'S3', 'synopsis.txt'), 'Alone.');
  write(path.join(data, 'S4', 'content.rtf'), rtf('\\pard {Together.}\\par'));
  write(path.join(data, 'S4', 'synopsis.txt'), 'Together.');

  write(path.join(data, 'R1', 'content.rtf'), rtf('\\pard {Ur, Uruk.}\\par{\\pict\\pngblip 00}\\par'));
  write(path.join(data, 'R4', 'content.rtf'), rtf('\\pard \\par'));
  write(path.join(data, 'T1', 'content.rtf'), rtf('\\pard {Gone.}\\par'));

  write(path.join(dir, 'Snapshots', 'S1.snapshots', 'index.xml'), '<Snapshots/>');

  return dir;
}

//Scrivener 2 for Mac and 1 for Windows: every document's files side by side in Files/Docs, named
//by the binder's numeric ID, and the project notes outside the binder altogether.
function makeScrivener2Project(){
  var dir = path.join(tempDir(), 'Old Book.scriv');
  var docs = path.join(dir, 'Files', 'Docs');

  write(path.join(dir, 'Old Book.scrivx'), '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<ScrivenerProject Version="1.5" Creator="SCRWIN-1.9.6.0"><Binder>' +
      item({ ID: '0', UUID: 'D', Type: 'DraftFolder' }, 'Manuscript', children(
        item({ ID: '7', UUID: 'A', Type: 'Text' }, '01 Opening'),
        item({ ID: '8', UUID: 'B', Type: 'Text' }, '02 Middle')
      )) +
    '</Binder></ScrivenerProject>');

  write(path.join(docs, '7.rtf'), rtf('\\pard\\qc {Chapter 01}\\par\\pard {\\tab Text.}\\par'));
  write(path.join(docs, '7_synopsis.txt'), 'It begins');
  write(path.join(docs, '7_notes.rtf'), rtf('\\pard {A note.}\\par'));
  write(path.join(docs, '8.rtf'), rtf('\\pard {More.}\\par'));
  write(path.join(dir, 'Files', 'ProjectNotes', 'index.xml'), '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<ProjectNotes Version="1.0"><Note ID="10"><Title>General</Title></Note></ProjectNotes>');
  write(path.join(dir, 'Files', 'ProjectNotes', 'Note-10.rtf'), rtf('\\pard {BIG STUFF}\\par'));

  return dir;
}

// --- Scrivener 3 --------------------------------------------------------------------------------

test('the Manuscript becomes the chapters and the rest of the binder Reference, in binder order', async function(){
  var dir = makeScrivener3Project();
  var result = await importProject(path.join(dir, 'My Novel.scrivx'));

  assert.deepStrictEqual(result.chapters.map(function(chapter){ return [chapter.title, chapter.list || 'chapters']; }), [
    ['Chapter One', 'chapters'],
    ['Chapter Two', 'chapters'],
    ['Chapter Three', 'chapters'],
    ['Places', 'reference']
  ]);
  assert.deepStrictEqual(result.metadata, { title: 'The Long Walk', author: 'A. Writer' });
});

test('a chapter folder\'s scenes are one chapter, a blank line apart, with their footnotes numbered for the chapter', async function(){
  var result = await importProject(path.join(makeScrivener3Project(), 'My Novel.scrivx'));
  var chapterOne = result.chapters[0];

  assert.strictEqual(textOf(chapterOne.delta), 'She came home.\n\nShe left.[fn]\nOn foot.\n');
  assert.deepStrictEqual(chapterOne.delta.ops.filter(function(op){ return typeof op.insert !== 'string'; }), [
    { insert: { footnote: { n: '1' } } }
  ]);
  assert.ok(chapterOne.delta.ops.some(function(op){ return op.attributes && op.attributes.footnoteBody === '1'; }));
});

test('a folder\'s synopsis is its chapter\'s summary; a folder without one is summed up by its scenes', async function(){
  var result = await importProject(path.join(makeScrivener3Project(), 'My Novel.scrivx'));

  assert.strictEqual(result.chapters[0].summary, 'She arrives, and leaves.');
  assert.strictEqual(result.chapters[1].summary, 'The walk');
  assert.strictEqual(result.chapters[2].summary, 'Alone. Together.');
  assert.strictEqual(result.chapters[3].summary, null);
});

test('scene notes and inline annotations go into the chapter\'s notes, under each scene\'s title', async function(){
  var result = await importProject(path.join(makeScrivener3Project(), 'My Novel.scrivx'));

  assert.deepStrictEqual(result.chapters[0].notes.ops, [
    { insert: 'Arrival', attributes: { bold: true } }, { insert: '\n' },
    { insert: 'Check the train times.\n' },
    { insert: 'Departure', attributes: { bold: true } }, { insert: '\n' },
    { insert: 'Annotation: Too abrupt?' }, { insert: '\n' }
  ]);
});

test('linked comments come from content.comments: a comment into the notes, a linked footnote into the text', async function(){
  var result = await importProject(path.join(makeScrivener3Project(), 'My Novel.scrivx'));
  var chapterTwo = result.chapters[1];

  assert.strictEqual(textOf(chapterTwo.delta), 'The long walk home.[fn] x link\nA linked note.\n');
  assert.deepStrictEqual(chapterTwo.notes.ops, [{ insert: 'Comment on "long walk": Too slow?' }, { insert: '\n' }]);
});

test('the report says what came in, what was left out and what was changed', async function(){
  var result = await importProject(path.join(makeScrivener3Project(), 'My Novel.scrivx'));

  assert.deepStrictEqual(result.report, {
    imported: 'Imported 3 chapters and 1 Reference document from My Novel.',
    omitted: [
      '2 images, 1 PDF from the binder. Only text documents can be imported.',
      '1 picture inside documents.',
      '1 item in the Trash.',
      'Highlighting (1 place). The text is kept.',
      'Labels, status and keywords (on 1 document).',
      'Snapshots (1 document had some).',
      'Fonts, text sizes, colours, line spacing and Scrivener\'s compile settings. WareWoolf uses its own.'
    ],
    changed: [
      '1 link kept as text. The web addresses are gone.',
      '2 inline annotations and comments moved into the chapter notes.'
    ]
  });
});

test('with Reference unticked only the Manuscript comes in, and the report counts what stayed behind', async function(){
  var result = await importProject(path.join(makeScrivener3Project(), 'My Novel.scrivx'), { includeReference: false });

  assert.deepStrictEqual(result.chapters.map(function(chapter){ return chapter.title; }), ['Chapter One', 'Chapter Two', 'Chapter Three']);
  assert.ok(result.report.omitted.indexOf('1 document outside the Manuscript (Research and the rest of the binder).') !== -1);
  assert.ok(result.report.omitted[0].indexOf('2 images, 1 PDF') === 0);
});

test('binder titles can be added as each chapter\'s heading, and only to chapters', async function(){
  var result = await importProject(path.join(makeScrivener3Project(), 'My Novel.scrivx'), { titleHeadings: true });

  assert.deepStrictEqual(result.chapters[2].delta.ops.slice(0, 2), [
    { insert: 'Chapter Three' }, { insert: '\n', attributes: { header: 1 } }
  ]);
  assert.strictEqual(textOf(result.chapters[2].delta), 'Chapter Three\nAlone.\n\nTogether.\n');
  assert.strictEqual(textOf(result.chapters[3].delta), 'Ur, Uruk.\n');
});

test('the .scriv folder itself can be given instead of its .scrivx', async function(){
  var result = await importProject(makeScrivener3Project());
  assert.strictEqual(result.chapters.length, 4);
});

// --- Scrivener 2 / Scrivener for Windows 1 ------------------------------------------------------

test('a Files/Docs project reads each document by its binder ID, with its synopsis and notes', async function(){
  var result = await importProject(path.join(makeScrivener2Project(), 'Old Book.scrivx'));
  var opening = result.chapters[0];

  assert.strictEqual(opening.title, '01 Opening');
  assert.deepStrictEqual(opening.delta.ops, [
    { insert: 'Chapter 01' }, { insert: '\n', attributes: { align: 'center' } }, { insert: '\tText.\n' }
  ]);
  assert.strictEqual(opening.summary, 'It begins');
  assert.deepStrictEqual(opening.notes, { ops: [{ insert: 'A note.\n' }] });
  //No ProjectProperties before Scrivener 3: the project is named after its folder.
  assert.deepStrictEqual(result.metadata, { title: 'Old Book', author: '' });
});

test('project notes from before Scrivener 3 come in as a Reference document, as Scrivener 3 upgrades them', async function(){
  var result = await importProject(path.join(makeScrivener2Project(), 'Old Book.scrivx'));

  assert.deepStrictEqual(result.chapters.map(function(chapter){ return [chapter.title, chapter.list || 'chapters']; }), [
    ['01 Opening', 'chapters'], ['02 Middle', 'chapters'], ['General', 'reference']
  ]);
  assert.strictEqual(textOf(result.chapters[2].delta), 'BIG STUFF\n');
});

// --- failure ------------------------------------------------------------------------------------

test('a folder that is not a Scrivener project is logged and imports nothing', async function(t){
  var logged = [];
  t.mock.method(errorLog, 'logError', function(err){ logged.push(err); });

  var result = await importProject(tempDir());

  assert.deepStrictEqual(result.chapters, []);
  assert.strictEqual(result.report, null);
  assert.strictEqual(logged.length, 1);
  assert.match(logged[0].message, /no \.scrivx binder/);
});

// --- import.js --------------------------------------------------------------------------------

function importThroughController(target, options){
  delete require.cache[importCtrlPath];
  var { importScrivenerFile } = require(importCtrlPath);
  return new Promise(function(resolve){
    importScrivenerFile(target, options, function(chapters, metadata, report){
      resolve({ chapters: chapters, metadata: metadata, report: report });
    });
  });
}

test('"Filename" labels number the chapters after the project and leave Reference titles alone', async function(){
  var result = await importThroughController(path.join(makeScrivener3Project(), 'My Novel.scrivx'), { chapLabels: 'filename' });

  assert.deepStrictEqual(result.chapters.map(function(chapter){ return chapter.title; }), [
    'The Long Walk 1', 'The Long Walk 2', 'The Long Walk 3', 'Places'
  ]);
  assert.strictEqual(result.chapters[0].summary, 'She arrives, and leaves.');
  assert.ok(result.report.imported.indexOf('Imported 3 chapters') === 0);
});

test('the project\'s title is handed on only when the writer asked for it', async function(){
  var dir = makeScrivener3Project();
  var asked = await importThroughController(path.join(dir, 'My Novel.scrivx'), { chapLabels: 'firstLine' });
  var declined = await importThroughController(path.join(dir, 'My Novel.scrivx'), { chapLabels: 'firstLine', useMetadata: false });

  assert.deepStrictEqual(asked.metadata, { title: 'The Long Walk', author: 'A. Writer' });
  assert.strictEqual(declined.metadata, null);
  assert.strictEqual(asked.chapters[0].title, 'Chapter One');
});
