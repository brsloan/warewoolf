const test = require('node:test');
const assert = require('node:assert');
const { JSDOM } = require('jsdom');
const { assertDialogDescribed, assertControlsNamed } = require('./helpers');

const fileDialogDisplayPath = require.resolve('../src/components/views/file-dialog_display');
const fileManagerPath = require.resolve('../src/components/controllers/file-manager');

//file-dialog_display.js destructures getFileList/getParentDirectory from the file-manager
//controller at require-time, so mocking them only takes effect if the cache is primed before
//file-dialog_display.js is (re-)required - same pattern as corkboard_display.test.js.
//getFileList now goes through the platform facade and is async, so showFileDialog() is too -
//every test below awaits it (and any handler that lists a directory again) before asserting.
function freshFileDialogDisplay(mocks){
  delete require.cache[fileDialogDisplayPath];
  require.cache[fileManagerPath] = {
    id: fileManagerPath,
    filename: fileManagerPath,
    loaded: true,
    exports: {
      getFileList: mocks.getFileList,
      getParentDirectory: mocks.getParentDirectory || function(p){ return p.slice(0, p.lastIndexOf('/')) || '/'; }
    }
  };
  return require(fileDialogDisplayPath);
}

//closePopupDialogs() falls back to focusEditor(), which reaches for this fixed shell by id -
//same shell used in corkboard_display.test.js.
function bodyShell(){
  return '<div id="editor-container"><div class="ql-editor"></div></div>';
}

function dirent(name, isDir){
  return { name: name, isDirectory: isDir };
}

function keydown(target, key){
  target.dispatchEvent(new window.KeyboardEvent('keydown', { key: key, bubbles: true, cancelable: true }));
}

function flushMicrotasks(){
  return new Promise(function(resolve){ setImmediate(resolve); });
}

async function keydownAndFlush(target, key){
  keydown(target, key);
  await flushMicrotasks();
}

//fileListSelect is a multi-select, and populateFileList() leaves "< Parent Directory" selected -
//selecting another option on top of that (without clearing it first) leaves both selected, and
//.selectedIndex/.value then resolve to the earlier "uplevel" option instead of the one intended.
function selectOnly(selectEl, value){
  Array.from(selectEl.options).forEach(function(o){ o.selected = (o.value === value); });
}

function baseOptions(overrides){
  return Object.assign({
    title: 'Test dialog',
    defaultPath: '/proj/docs',
    filters: [{ name: 'Documents', extensions: ['docx'] }],
    bookmarkedPaths: [],
    projectDirectory: '/proj/',
    dialogType: 'save'
  }, overrides);
}

test.beforeEach(function(){
  const dom = new JSDOM('<!doctype html><html><body>' + bodyShell() + '</body></html>');
  global.window = dom.window;
  global.document = dom.window.document;
});

test.afterEach(function(){
  delete require.cache[fileDialogDisplayPath];
  delete require.cache[fileManagerPath];
  delete global.window;
  delete global.document;
});

test('save dialog: pressing Enter in the filename field sanitizes the name and fixes the extension, same as clicking Save', async function(t){
  var showFileDialog = freshFileDialogDisplay({
    getFileList: async function(){ return []; }
  });
  var callbackArgs = [];

  await showFileDialog(baseOptions(), function(result){ callbackArgs.push(result); });

  var filenameIn = document.querySelector('.save-input[type="text"]');
  //Multiple dots and an illegal Windows filename character, with the wrong extension -
  //regression coverage for both the join('.') fix and the Enter handler now routing through
  //saveSelectedFile()'s sanitize/extension-check instead of using the raw value.
  filenameIn.value = 'my:notes.v2.pdf';
  keydown(filenameIn, 'Enter');

  assert.strictEqual(callbackArgs.length, 1);
  assert.strictEqual(callbackArgs[0], '/proj/docs/mynotes.v2.docx');
});

test('save dialog: clicking Save applies the same normalization as Enter', async function(t){
  var showFileDialog = freshFileDialogDisplay({
    getFileList: async function(){ return []; }
  });
  var callbackArgs = [];

  await showFileDialog(baseOptions(), function(result){ callbackArgs.push(result); });

  var filenameIn = document.querySelector('.save-input[type="text"]');
  filenameIn.value = 'my:notes.v2.pdf';
  var saveBtn = Array.from(document.querySelectorAll('button')).find(function(b){ return b.innerHTML === 'Save'; });
  saveBtn.onclick();

  assert.strictEqual(callbackArgs.length, 1);
  assert.strictEqual(callbackArgs[0], '/proj/docs/mynotes.v2.docx');
});

test('save dialog: an empty filters list does not throw and defaults the filename field to empty', async function(t){
  var showFileDialog = freshFileDialogDisplay({
    getFileList: async function(){ return []; }
  });

  await assert.doesNotReject(function(){
    return showFileDialog(baseOptions({ filters: [] }), function(){});
  });

  var filenameIn = document.querySelector('.save-input[type="text"]');
  assert.strictEqual(filenameIn.value, '');
});

//A screenplay export starts the name from the project title; everything else keeps the bare
//extension it always had, and a blank title is the same as none.
test('save dialog: defaultFilename pre-fills the box with the name and the extension', async function(t){
  var showFileDialog = freshFileDialogDisplay({
    getFileList: async function(){ return []; }
  });

  //Each call adds a dialog of its own, so the newest box is the last one on the page.
  function latestBox(){
    var boxes = document.querySelectorAll('.save-input[type="text"]');
    return boxes[boxes.length - 1];
  }

  await showFileDialog(baseOptions({ defaultFilename: 'Big Fish' }), function(){});
  assert.strictEqual(latestBox().value, 'Big Fish.docx');

  await showFileDialog(baseOptions({ defaultFilename: '   ' }), function(){});
  assert.strictEqual(latestBox().value, '.docx');

  await showFileDialog(baseOptions(), function(){});
  assert.strictEqual(latestBox().value, '.docx');
});

test('open dialog: pressing Enter on a directory entry navigates into it', async function(t){
  var getFileListCalls = [];
  var showFileDialog = freshFileDialogDisplay({
    getFileList: async function(dirPath){
      getFileListCalls.push(dirPath);
      if(dirPath === '/proj/docs')
        return [dirent('sub', true), dirent('notes.docx', false)];
      return [];
    }
  });

  await showFileDialog(baseOptions({ dialogType: 'open' }), function(){});

  var fileListSelect = document.querySelector('.file-manager-list');
  selectOnly(fileListSelect, 'sub');
  await keydownAndFlush(fileListSelect, 'Enter');

  assert.deepStrictEqual(getFileListCalls, ['/proj/docs', '/proj/docs/sub']);
  assert.strictEqual(document.querySelector('p').innerText, '/proj/docs/sub');
});

test('open dialog: pressing Enter on a file entry calls back with its full path', async function(t){
  var showFileDialog = freshFileDialogDisplay({
    getFileList: async function(){ return [dirent('sub', true), dirent('notes.docx', false)]; }
  });
  var callbackArgs = [];

  await showFileDialog(baseOptions({ dialogType: 'open' }), function(result){ callbackArgs.push(result); });

  var fileListSelect = document.querySelector('.file-manager-list');
  selectOnly(fileListSelect, 'notes.docx');
  keydown(fileListSelect, 'Enter');

  assert.strictEqual(callbackArgs.length, 1);
  assert.deepStrictEqual(callbackArgs[0], ['/proj/docs/notes.docx']);
});

//Issue #11: the dialog was keyboard-only, so a mouse user had no way to go up a level. Double-click
//now does whatever Enter does on the entry it lands on.
function dblclick(target){
  target.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
}

test('open dialog: double-clicking "< Parent Directory" goes up a level', async function(t){
  var showFileDialog = freshFileDialogDisplay({
    getFileList: async function(){ return []; },
    getParentDirectory: function(){ return '/proj'; }
  });

  await showFileDialog(baseOptions({ dialogType: 'open' }), function(){});

  var fileListSelect = document.querySelector('.file-manager-list');
  selectOnly(fileListSelect, 'uplevel');
  dblclick(fileListSelect);
  await flushMicrotasks();

  assert.strictEqual(document.querySelector('p').innerText, '/proj');
});

test('open dialog: double-clicking a folder goes into it and double-clicking a file opens it', async function(t){
  var showFileDialog = freshFileDialogDisplay({
    getFileList: async function(dirPath){
      return dirPath === '/proj/docs' ? [dirent('sub', true)] : [dirent('notes.docx', false)];
    }
  });
  var callbackArgs = [];

  await showFileDialog(baseOptions({ dialogType: 'open' }), function(result){ callbackArgs.push(result); });

  var fileListSelect = document.querySelector('.file-manager-list');
  selectOnly(fileListSelect, 'sub');
  dblclick(fileListSelect);
  await flushMicrotasks();
  assert.strictEqual(document.querySelector('p').innerText, '/proj/docs/sub');

  selectOnly(fileListSelect, 'notes.docx');
  dblclick(fileListSelect);
  await flushMicrotasks();
  assert.deepStrictEqual(callbackArgs, [['/proj/docs/sub/notes.docx']]);
});

test('open dialog: double-clicking a folder shortcut browses it', async function(t){
  var showFileDialog = freshFileDialogDisplay({ getFileList: async function(){ return []; } });

  await showFileDialog(baseOptions({ dialogType: 'open', bookmarkedPaths: ['/elsewhere'] }), function(){});

  var dirShortcutSelect = document.querySelector('.file-dir-shortcuts');
  dirShortcutSelect.value = '/elsewhere';
  dblclick(dirShortcutSelect);
  await flushMicrotasks();

  assert.strictEqual(document.querySelector('p').innerText, '/elsewhere');
});

test('open dialog: a double-click with nothing selected does nothing', async function(t){
  var showFileDialog = freshFileDialogDisplay({ getFileList: async function(){ return []; } });
  var callbackArgs = [];

  await showFileDialog(baseOptions({ dialogType: 'open' }), function(result){ callbackArgs.push(result); });

  var fileListSelect = document.querySelector('.file-manager-list');
  selectOnly(fileListSelect, null);
  assert.doesNotThrow(function(){ dblclick(fileListSelect); });
  await flushMicrotasks();

  assert.strictEqual(document.querySelector('p').innerText, '/proj/docs');
  assert.deepStrictEqual(callbackArgs, []);
});

//A Scrivener project is a ".scriv" folder that the Mac's Finder shows as one file.
function scrivenerOptions(){
  return baseOptions({ dialogType: 'open', filters: [{ name: 'Scrivener', extensions: ['scrivx'], packages: ['scriv'] }] });
}

test('open dialog: a folder named in the filter\'s packages is listed as a file, without the folder mark', async function(t){
  var showFileDialog = freshFileDialogDisplay({
    getFileList: async function(){
      return [dirent('Drafts', true), dirent('My Novel.scriv', true), dirent('Old.SCRIV', true), dirent('notes.docx', false)];
    }
  });

  await showFileDialog(scrivenerOptions(), function(){});

  var listed = Array.from(document.querySelectorAll('.file-manager-list option')).map(function(o){
    return [o.innerText, o.dataset.filetype || null];
  });
  assert.deepStrictEqual(listed, [
    ['< Parent Directory', null],
    ['> Drafts', 'dir'],
    ['My Novel.scriv', 'file'],
    ['Old.SCRIV', 'file']
  ]);
  assert.strictEqual(document.querySelectorAll('.popup-dialog select')[2].options[0].innerText, 'Scrivener (*.scriv, *.scrivx)');
});

test('open dialog: pressing Enter on a package chooses it rather than going inside', async function(t){
  var getFileListCalls = [];
  var showFileDialog = freshFileDialogDisplay({
    getFileList: async function(dirPath){
      getFileListCalls.push(dirPath);
      return [dirent('My Novel.scriv', true)];
    }
  });
  var callbackArgs = [];

  await showFileDialog(scrivenerOptions(), function(result){ callbackArgs.push(result); });

  var fileListSelect = document.querySelector('.file-manager-list');
  selectOnly(fileListSelect, 'My Novel.scriv');
  await keydownAndFlush(fileListSelect, 'Enter');

  assert.deepStrictEqual(callbackArgs, [['/proj/docs/My Novel.scriv']]);
  assert.deepStrictEqual(getFileListCalls, ['/proj/docs']);
});

test('open dialog: without packages in the filter, a .scriv folder is an ordinary folder', async function(t){
  var showFileDialog = freshFileDialogDisplay({
    getFileList: async function(){ return [dirent('My Novel.scriv', true)]; }
  });

  await showFileDialog(baseOptions({ dialogType: 'open' }), function(){});

  var option = document.querySelector('.file-manager-list option[value="My Novel.scriv"]');
  assert.strictEqual(option.dataset.filetype, 'dir');
  assert.strictEqual(option.innerText, '> My Novel.scriv');
});

//---------------------------------------------------------------------------
// directory shortcuts
//---------------------------------------------------------------------------

function shortcutValues(){
  return Array.from(document.querySelectorAll('.file-dir-shortcuts option')).map(function(o){ return o.value; });
}

test('the open project folder is offered as a shortcut alongside the standing bookmarks', async function(){
  var showFileDialog = freshFileDialogDisplay({ getFileList: async function(){ return []; } });

  await showFileDialog(baseOptions({ bookmarkedPaths: ['/docs', '/home'] }), function(){});

  //The trailing slash is trimmed so the entry matches how the bookmarks are written.
  assert.deepStrictEqual(shortcutValues(), ['/docs', '/home', '/proj']);
});

test('the project folder is not listed twice when it is already a bookmark', async function(){
  var showFileDialog = freshFileDialogDisplay({ getFileList: async function(){ return []; } });

  await showFileDialog(baseOptions({ bookmarkedPaths: ['/docs', '/proj'] }), function(){});

  assert.deepStrictEqual(shortcutValues(), ['/docs', '/proj']);
});

//An unsaved project has no directory yet, and previously this read `project.directory` off a
//global that may not have been there at all.
test('an unsaved project contributes no shortcut instead of throwing', async function(){
  var showFileDialog = freshFileDialogDisplay({ getFileList: async function(){ return []; } });

  await assert.doesNotReject(function(){
    return showFileDialog(baseOptions({ bookmarkedPaths: ['/docs'], projectDirectory: '' }), function(){});
  });
  assert.deepStrictEqual(shortcutValues(), ['/docs']);

  document.body.innerHTML = bodyShell();
  await assert.doesNotReject(function(){
    return showFileDialog(baseOptions({ bookmarkedPaths: ['/docs'], projectDirectory: undefined }), function(){});
  });
});

//The file dialog is a dialog named by the title the caller passed, and its two lists, the filename
//field and the type filter each have a name - none of them has visible label text.
test('the file dialog is named by its title and its lists and fields are labelled', async function(){
  var showFileDialog = freshFileDialogDisplay({ getFileList: async function(){ return []; } });

  await showFileDialog(baseOptions(), function(){});

  var popup = document.querySelector('.popup-dialog');
  assertDialogDescribed(popup, 'dialog');
  assert.strictEqual(document.getElementById(popup.getAttribute('aria-labelledby')).innerText, 'Test dialog');
  assert.ok(assertControlsNamed(popup) >= 3, 'the save dialog should have lists and a filename field to check');
});
