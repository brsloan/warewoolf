const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const errorLog = require('../src/components/controllers/error-log');
const { createPlatform } = require('../src/components/controllers/platform');
const { createNodeBacking } = require('../src/components/controllers/platform-node');
const chapterPath = require.resolve('../src/components/models/chapter');
const newChapter = require(chapterPath);

//chapter.js destructures `logError` from error-log.js at require-time, so a test that mocks it
//must re-require chapter.js afterward for the fresh destructure to see the mock - same reasoning
//as utils.test.js/wifi-manager.test.js. A fresh copy also starts with no platform configured, so
//it has to be handed one the same way render.js does.
function freshChapter(){
  delete require.cache[chapterPath];
  const fresh = require(chapterPath);
  fresh.setPlatform(platform);
  return fresh;
}

//Group C reaches the filesystem through the platform facade now. The backing takes no directories
//of its own for chapter work - every command is told which project directory to act in - so one
//instance serves every temp directory these tests create.
var platform;

test.before(function(){
  platform = createPlatform(createNodeBacking({
    paths: { userData: fs.mkdtempSync(path.join(os.tmpdir(), 'warewoolf-chapter-log-')) }
  }));
  errorLog.setPlatform(platform);
  newChapter.setPlatform(platform);
});

function textDelta(text){
  return { ops: [ { insert: text }, { insert: '\n' } ] };
}

//chapter.js resolves its file paths through the project it was built with, so each chapter under
//test is handed one standing for a project whose chapter files sit directly in `directory`.
function projectIn(directory){
  return { directory: directory, chapsDirectory: '' };
}

function tempDir(t){
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chapter-test-')) + path.sep;
  t.after(function(){
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

//---------------------------------------------------------------------------
// deleteChapterFile
//---------------------------------------------------------------------------

test('deleteChapterFile removes both the chapter file and its notes file', async function(t){
  const dir = tempDir(t);
  const chap = newChapter(projectIn(dir));
  chap.filename = 'chap1.txt';
  fs.writeFileSync(dir + 'chap1.txt', 'chapter text', 'utf8');
  fs.writeFileSync(dir + '-notes_chap1.txt', 'notes text', 'utf8');

  await chap.deleteFile();

  assert.ok(!fs.existsSync(dir + 'chap1.txt'));
  assert.ok(!fs.existsSync(dir + '-notes_chap1.txt'), 'notes file should be deleted along with the chapter file');
});

test('deleteChapterFile does not throw when there is no notes file', async function(t){
  const dir = tempDir(t);
  const chap = newChapter(projectIn(dir));
  chap.filename = 'chap1.txt';
  fs.writeFileSync(dir + 'chap1.txt', 'chapter text', 'utf8');

  await assert.doesNotReject(function(){ return chap.deleteFile(); });
  assert.ok(!fs.existsSync(dir + 'chap1.txt'));
});

//A chapter added but never saved has no file to delete. Reaching the command with a null filename
//would be refused as INVALID_ARGUMENT and logged, which is noise about nothing - render.js's
//deleteChapter() calls this unconditionally.
test('deleteChapterFile does nothing, quietly, for a chapter that was never saved', async function(t){
  const logged = [];
  t.mock.method(errorLog, 'logError', function(err){ logged.push(err); });
  const freshNewChapter = freshChapter();

  const chap = freshNewChapter(projectIn(tempDir(t)));

  await chap.deleteFile();

  assert.deepStrictEqual(logged, []);
});

//---------------------------------------------------------------------------
// saveFile
//---------------------------------------------------------------------------

test('saveFile writes the chapter under a new-title-derived filename and cleans up the old one', async function(t){
  const dir = tempDir(t);
  const chap = newChapter(projectIn(dir));
  chap.title = 'My Chapter';
  chap.filename = 'old.txt';
  chap.contents = textDelta('hello world');
  fs.writeFileSync(dir + 'old.txt', 'stale contents', 'utf8');

  await chap.saveFile();

  assert.strictEqual(chap.filename, 'My Chapter.txt');
  assert.ok(fs.existsSync(dir + 'My Chapter.txt'));
  assert.ok(!fs.existsSync(dir + 'old.txt'));
  assert.ok(!fs.existsSync(dir + 'old_v_tempold.txt'), 'temp backup should be cleaned up after a successful save');
  assert.strictEqual(chap.contents, null);
  assert.strictEqual(chap.hasUnsavedChanges, false);
});

test('saveFile renames the notes file to match a changed chapter filename', async function(t){
  const dir = tempDir(t);
  const chap = newChapter(projectIn(dir));
  chap.title = 'New Title';
  chap.filename = 'old.txt';
  chap.contents = textDelta('hello world');
  fs.writeFileSync(dir + 'old.txt', 'stale contents', 'utf8');
  fs.writeFileSync(dir + '-notes_old.txt', 'notes', 'utf8');

  await chap.saveFile();

  assert.strictEqual(chap.filename, 'New Title.txt');
  assert.ok(fs.existsSync(dir + '-notes_New Title.txt'));
  assert.ok(!fs.existsSync(dir + '-notes_old.txt'));
});

test('saveFile regression: a failed write restores the old file and does not repoint chap.filename at a file that was never created', async function(t){
  const dir = tempDir(t);
  const logErrorMock = t.mock.method(errorLog, 'logError', function(){});
  const freshNewChapter = freshChapter();

  const chap = freshNewChapter(projectIn(dir));
  chap.title = 'My Chapter';
  chap.filename = 'old.txt';
  chap.contents = textDelta('hello world');
  fs.writeFileSync(dir + 'old.txt', 'original contents', 'utf8');

  t.mock.method(fs, 'writeSync', function(){
    throw new Error('disk full');
  });

  await chap.saveFile();

  assert.strictEqual(logErrorMock.mock.calls.length, 1);
  //Filename must still point at a file that actually exists on disk
  assert.strictEqual(chap.filename, 'old.txt');
  t.mock.restoreAll();
  assert.ok(fs.existsSync(dir + 'old.txt'));
  assert.strictEqual(fs.readFileSync(dir + 'old.txt', 'utf8'), 'original contents');
  assert.ok(!fs.existsSync(dir + 'old_v_tempold.txt'), 'temp backup should be restored back to its original name');
});

//A failed save must leave the chapter dirty. Clearing the flag would mean the reader is never
//prompted about work that is only in memory, and closes the app on the strength of it.
test('saveFile leaves the chapter with unsaved changes when the write fails', async function(t){
  const dir = tempDir(t);
  t.mock.method(errorLog, 'logError', function(){});
  const freshNewChapter = freshChapter();

  const chap = freshNewChapter(projectIn(dir));
  chap.title = 'My Chapter';
  chap.contents = textDelta('hello world');
  chap.hasUnsavedChanges = true;
  t.mock.method(fs, 'writeSync', function(){ throw new Error('disk full'); });

  await chap.saveFile();

  assert.strictEqual(chap.hasUnsavedChanges, true);
  assert.deepStrictEqual(chap.contents, textDelta('hello world'),
    'the only copy of the text is the one in memory - it must not be dropped');
});

//The chapter's own file is the transaction; its notes are not. A notes failure is reported and the
//chapter stays dirty so the notes are retried and the reader is prompted about them - it used to
//clear hasUnsavedChanges before the notes were even attempted, so notes that never reached disk
//were dropped on exit without a word.
test('saveFile keeps the chapter dirty and reports it when the notes fail but the chapter is written', async function(t){
  const dir = tempDir(t);
  const logged = [];
  t.mock.method(errorLog, 'logError', function(err){ logged.push(err); });
  const freshNewChapter = freshChapter();

  const chap = freshNewChapter(projectIn(dir));
  chap.title = 'My Chapter';
  chap.contents = textDelta('hello world');
  chap.notes = textDelta('some notes');
  chap.hasUnsavedChanges = true;

  //openSync: chapter and notes text are written through writeFileAtomic's temp-file fd.
  const realOpen = fs.openSync;
  t.mock.method(fs, 'openSync', function(target){
    if(String(target).includes('-notes_'))
      throw new Error('notes disk full');
    return realOpen.apply(fs, arguments);
  });

  await chap.saveFile();
  t.mock.restoreAll();

  assert.strictEqual(chap.filename, 'My Chapter.txt', 'the chapter itself was written');
  assert.strictEqual(fs.readFileSync(dir + 'My Chapter.txt', 'utf8').includes('hello world'), true);
  assert.strictEqual(chap.hasUnsavedChanges, true, 'the notes are still only in memory');
  assert.deepStrictEqual(chap.notes, textDelta('some notes'));
  assert.strictEqual(logged.length, 1);
  assert.match(logged[0].message, /notes were not/);
});

//---------------------------------------------------------------------------
// saveCopy
//---------------------------------------------------------------------------

test('saveCopy writes a new file and points the chapter at it', async function(t){
  const dir = tempDir(t);
  const chap = newChapter(projectIn(dir));
  chap.title = 'Copy Target';
  chap.contents = textDelta('copied text');

  await chap.saveCopy();

  assert.strictEqual(chap.filename, 'Copy Target.txt');
  assert.ok(fs.existsSync(dir + 'Copy Target.txt'));
});

test('saveCopy regression: a failed write leaves chap.filename unchanged instead of pointing at a nonexistent file', async function(t){
  const dir = tempDir(t);
  const logErrorMock = t.mock.method(errorLog, 'logError', function(){});
  const freshNewChapter = freshChapter();

  const chap = freshNewChapter(projectIn(dir));
  chap.title = 'Copy Target';
  chap.filename = 'original.txt';
  chap.contents = textDelta('copied text');

  t.mock.method(fs, 'writeSync', function(){
    throw new Error('disk full');
  });

  await chap.saveCopy();

  assert.strictEqual(logErrorMock.mock.calls.length, 1);
  assert.strictEqual(chap.filename, 'original.txt');
  t.mock.restoreAll();
});

//---------------------------------------------------------------------------
// getFile / saveNotesFile round trip
//---------------------------------------------------------------------------

test('saveNotesFile then getNotesFile round-trips notes content', async function(t){
  const dir = tempDir(t);
  const chap = newChapter(projectIn(dir));
  chap.filename = 'chap1.txt';
  chap.notes = textDelta('some notes');

  await chap.saveNotesFile();

  assert.strictEqual(chap.notes, null);
  const reloaded = await chap.getNotesFile();
  assert.strictEqual(reloaded.ops[0].insert, 'some notes');
});

test('getNotesFile returns null for a chapter that has no notes on disk', async function(t){
  const dir = tempDir(t);
  const chap = newChapter(projectIn(dir));
  chap.filename = 'chap1.txt';
  fs.writeFileSync(dir + 'chap1.txt', 'body', 'utf8');

  assert.strictEqual(await chap.getNotesFile(), null);
});

//Chapter files are MarkdownFic now, but projects saved by v1.1 and earlier hold JSON under a .pup
//name. The platform hands back text either way and the format is decided here from the filename.
test('getFile parses a legacy .pup chapter as JSON and a .txt chapter as MarkdownFic', async function(t){
  const dir = tempDir(t);

  const legacy = newChapter(projectIn(dir));
  legacy.filename = 'legacy.pup';
  fs.writeFileSync(dir + 'legacy.pup', JSON.stringify(textDelta('json chapter')), 'utf8');

  const modern = newChapter(projectIn(dir));
  modern.filename = 'modern.txt';
  fs.writeFileSync(dir + 'modern.txt', 'markdownfic chapter\n', 'utf8');

  assert.strictEqual((await legacy.getFile()).ops[0].insert, 'json chapter');
  assert.match((await modern.getFile()).ops[0].insert, /markdownfic chapter/);
});

//---------------------------------------------------------------------------
// screenplays (docs/screenplay-plan.md, Phase 2)
//---------------------------------------------------------------------------

//The codec a chapter's file goes through is chosen by its extension, and nothing else in the
//chapter changes: a script is a delta in memory, saved and loaded by the same commands.
test('getFile parses a .fountain chapter as a screenplay and adopts its title page onto the project', async function(t){
  const dir = tempDir(t);
  const proj = projectIn(dir);
  proj.title = 'stale';
  const script = newChapter(proj);
  script.filename = 'script.fountain';
  fs.writeFileSync(dir + 'script.fountain', 'Title: Big Fish\nAuthor: John August\n\nINT. HOUSE - DAY\n\nBOB\nHi.\n', 'utf8');

  const delta = await script.getFile();

  assert.deepStrictEqual(delta.ops, [
    { insert: 'INT. HOUSE - DAY' }, { insert: '\n', attributes: { element: 'scene' } },
    { insert: 'BOB' }, { insert: '\n', attributes: { element: 'character' } },
    { insert: 'Hi.' }, { insert: '\n', attributes: { element: 'dialogue' } }
  ]);
  assert.deepStrictEqual(proj.titlePage, [{ key: 'Title', values: ['Big Fish'] }, { key: 'Author', values: ['John August'] }]);
  assert.strictEqual(proj.title, 'Big Fish', 'the file wins');
  assert.strictEqual(proj.author, 'John August');
});

test('saveFile writes a .fountain chapter as Fountain with the project title page at its head', async function(t){
  const dir = tempDir(t);
  const proj = projectIn(dir);
  proj.titlePage = [{ key: 'Title', values: ['Test'] }];
  const script = newChapter(proj);
  script.title = 'Test';
  script.filename = 'Test.fountain';
  script.contents = { ops: [
    { insert: 'INT. HOUSE - DAY' }, { insert: '\n', attributes: { element: 'scene' } },
    { insert: 'bob' }, { insert: '\n', attributes: { element: 'character' } },
    { insert: 'Hi.' }, { insert: '\n', attributes: { element: 'dialogue' } }
  ] };

  await script.saveFile();

  assert.strictEqual(script.filename, 'Test.fountain', 'the extension follows the file, not the default');
  assert.strictEqual(fs.readFileSync(dir + 'Test.fountain', 'utf8'), 'Title: Test\n\nINT. HOUSE - DAY\n\n@bob\nHi.\n');
  assert.strictEqual(script.hasUnsavedChanges, false);
});

//A script that has never been saved has no filename to be told its codec by, so the stamp
//createNewProject puts on it is what decides - once, for the first save.
test('a chapter stamped format: fountain is allocated a .fountain filename on its first save, and a copy', async function(t){
  const dir = tempDir(t);
  const script = newChapter(projectIn(dir));
  script.format = 'fountain';
  script.title = 'My Script';
  script.contents = textDelta('FADE IN:');

  await script.saveFile();
  assert.strictEqual(script.filename, 'My Script.fountain');
  assert.strictEqual(fs.readFileSync(dir + 'My Script.fountain', 'utf8'), 'FADE IN:\n');

  script.contents = textDelta('FADE IN:');
  await script.saveCopy();
  assert.strictEqual(script.filename, 'My Script_2.fountain');
});

test('a .fountain chapter round-trips through save and load', async function(t){
  const dir = tempDir(t);
  const proj = projectIn(dir);
  const script = newChapter(proj);
  script.format = 'fountain';
  script.title = 'Round Trip';
  script.contents = { ops: [
    { insert: 'INT. HOUSE - DAY' }, { insert: '\n', attributes: { element: 'scene' } },
    { insert: 'A ' }, { insert: 'quiet', attributes: { italic: true } }, { insert: ' room.' }, { insert: '\n' },
    { insert: 'BOB' }, { insert: '\n', attributes: { element: 'character' } },
    { insert: '(low)' }, { insert: '\n', attributes: { element: 'parenthetical' } },
    { insert: 'Hi.' }, { insert: '\n', attributes: { element: 'dialogue' } },
    { insert: 'CUT TO:' }, { insert: '\n', attributes: { element: 'transition' } }
  ] };
  const expected = JSON.parse(JSON.stringify(script.contents));

  await script.saveFile();
  assert.deepStrictEqual(await script.getFile(), expected);
});

//Properties changes the project's title page, and the script has to be rewritten with it. A script
//not in memory is read back from its file for that - and the file's title page, the older one,
//must not win over the project's on the way.
test('saving a script that is not in memory keeps the project\'s newer title page', async function(t){
  const dir = tempDir(t);
  const proj = projectIn(dir);
  const script = newChapter(proj);
  script.title = 'Test';
  script.filename = 'Test.fountain';
  fs.writeFileSync(dir + 'Test.fountain', 'Title: Old\n\nINT. HOUSE - DAY\n', 'utf8');

  proj.titlePage = [{ key: 'Title', values: ['New'] }];
  script.hasUnsavedChanges = true;
  await script.saveFile();

  assert.strictEqual(fs.readFileSync(dir + 'Test.fountain', 'utf8'), 'Title: New\n\nINT. HOUSE - DAY\n');
  assert.deepStrictEqual(proj.titlePage, [{ key: 'Title', values: ['New'] }]);
});

test('the native side refuses a chapter extension outside its list', async function(t){
  const dir = tempDir(t);
  await assert.rejects(platform.saveChapter({ projectDir: dir, chapsDir: '', title: 'x', mdfc: 'x', extension: '.exe' }),
    function(err){ return /extension/.test(err.message); });
  await assert.rejects(platform.saveChapterAtomic({ projectDir: dir, chapsDir: '', oldFilename: null, title: 'x', mdfc: 'x', extension: '../x' }),
    function(err){ return /extension/.test(err.message); });
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('isFountainFile and isFountainChapter', function(){
  assert.strictEqual(newChapter.isFountainFile('a.fountain'), true);
  assert.strictEqual(newChapter.isFountainFile('A.FOUNTAIN'), true);
  assert.strictEqual(newChapter.isFountainFile('a.txt'), false);
  assert.strictEqual(newChapter.isFountainFile(null), false);

  var chap = newChapter();
  assert.strictEqual(newChapter.isFountainChapter(chap), false);
  chap.format = 'fountain';
  assert.strictEqual(newChapter.isFountainChapter(chap), true, 'the stamp decides while there is no file');
  chap.filename = 'chapter.txt';
  assert.strictEqual(newChapter.isFountainChapter(chap), false, 'the file decides once there is one');
});

//---------------------------------------------------------------------------
// parent project
//---------------------------------------------------------------------------

//This is the case the old bare `project` global made impossible: there was one of it, so there was
//only ever one set of directories for every chapter in the process to share.
test('two chapters with the same title write into their own projects rather than colliding', async function(t){
  const dirOne = tempDir(t);
  const dirTwo = tempDir(t);

  const chapOne = newChapter(projectIn(dirOne));
  chapOne.title = 'Shared Name';
  chapOne.contents = textDelta('from project one');
  await chapOne.saveFile();

  const chapTwo = newChapter(projectIn(dirTwo));
  chapTwo.title = 'Shared Name';
  chapTwo.contents = textDelta('from project two');
  await chapTwo.saveFile();

  assert.strictEqual(chapOne.filename, 'Shared Name.txt');
  assert.strictEqual(chapTwo.filename, 'Shared Name.txt');
  assert.match(fs.readFileSync(dirOne + 'Shared Name.txt', 'utf8'), /from project one/);
  assert.match(fs.readFileSync(dirTwo + 'Shared Name.txt', 'utf8'), /from project two/);
});

//The directory is resolved on each use rather than captured when the chapter is built, so Save As
//moving a project in place takes its chapters with it.
test('a chapter follows its project to a new directory instead of caching the old one', async function(t){
  const dirOne = tempDir(t);
  const dirTwo = tempDir(t);
  const proj = projectIn(dirOne);

  const chap = newChapter(proj);
  chap.title = 'Travelling';
  chap.contents = textDelta('first home');
  await chap.saveFile();

  assert.ok(fs.existsSync(dirOne + 'Travelling.txt'));

  proj.directory = dirTwo;
  chap.contents = textDelta('second home');
  await chap.saveFile();

  assert.ok(fs.existsSync(dirTwo + 'Travelling.txt'));
  assert.match(fs.readFileSync(dirTwo + 'Travelling.txt', 'utf8'), /second home/);
});

test('a chapter built without a project says so, rather than failing on an undefined lookup', async function(t){
  const logged = [];
  t.mock.method(errorLog, 'logError', function(err){ logged.push(err); });
  const freshNewChapter = freshChapter();

  const orphan = freshNewChapter();
  orphan.title = 'Orphan';
  orphan.contents = textDelta('nowhere to go');

  await orphan.saveFile();

  assert.strictEqual(logged.length, 1);
  assert.match(logged[0].message, /has no parent project/);
});

//A silent no-op here would be data loss behind a clean-looking return, so an unconfigured module
//says so rather than pretending the save happened.
test('a chapter with no platform configured refuses to save rather than quietly doing nothing', async function(t){
  const dir = tempDir(t);
  const logged = [];
  t.mock.method(errorLog, 'logError', function(err){ logged.push(err); });

  delete require.cache[chapterPath];
  const unconfigured = require(chapterPath);
  t.after(function(){ delete require.cache[chapterPath]; });

  const chap = unconfigured(projectIn(dir));
  chap.title = 'Nowhere';
  chap.contents = textDelta('text');

  await chap.saveFile();

  assert.strictEqual(logged.length, 1);
  assert.match(logged[0].message, /no platform has been configured/);
  assert.ok(!fs.existsSync(dir + 'Nowhere.txt'));
});
