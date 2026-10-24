const Quill = require('quill');
const { createPlatform } = require('./components/controllers/platform');
const { createIpcBacking } = require('./components/controllers/platform-ipc');
const getUserSettings = require('./components/models/user-settings');
const newChapter = require('./components/models/chapter');
const newProject = require('./components/models/project');
const autosaver = require('./components/controllers/autosave');
const chapterList = require('./components/controllers/chapter-list');
const { registerKeybindings } = require('./components/controllers/keybindings');
const { applyQuillShortcuts, splitDeltaAtIndices } = require('./components/controllers/quill-utils');
const { attachAutocorrect } = require('./components/controllers/autocorrect');
const { createUndoHistories } = require('./components/controllers/undo-histories');
const { registerFootnoteBlots } = require('./components/blots/footnotes');
const { registerScreenplayFormats, SCREENPLAY_FORMATS } = require('./components/blots/screenplay');
const {
  loadScreenplayDelta,
  attachScreenplayKeys,
  attachAutocomplete,
  attachScreenplayTyping,
  markEstimatedPages,
  sceneIndex,
  sceneAt,
  previousSceneStart,
  nextSceneStart,
  moveScenes,
  sceneBlock,
  splitScenes,
  appendScenes,
  renameName,
  elementOf
} = require('./components/controllers/screenplay-editor');
const {
  applyStructuralFootnoteChanges,
  containsFootnotes,
  renumberFootnotes,
  renumberFootnotesInPlace,
  redistributeFootnotes
} = require('./components/controllers/reconcile-footnotes');
const {
  footnoteEnterBinding,
  attachFootnoteClipboard,
  markerAt
} = require('./components/controllers/footnote-navigation');
const { resolveShortcuts } = require('./components/models/shortcuts');
const { resolveAutocorrect } = require('./components/models/autocorrect');
const { resolveFontStack } = require('./components/models/fonts');
const { resolveLineHeight } = require('./components/models/line-heights');
const { setSelectedDictionaries, setProjectWords, releaseSpellchecker } = require('./components/controllers/spellcheck');
const { normalizeSlashes } = require('./components/controllers/path-utils');
const { enableTypewriterMode, disableTypewriterMode } = require('./components/controllers/typewriter-mode');
const {
  removeElementsByClass,
  disableSearchView
} = require('./components/controllers/utils');
const { showBattery } = require('./components/views/battery_display');
const { showElementFormat } = require('./components/views/format_display');
const {
  renderChapterList,
  renameChapterInList,
  renameSceneInList,
  markActiveSceneRow,
  scrollIntoViewIfNeeded
} = require('./components/views/chapter-list_display');

//The single boundary to the OS and the main process - see platform.js. getAppPaths/
//getFileRequestedOnOpen used to be sendSync calls made here at module load; both are now regular
//commands, which means both are promises, which is why loadPlatformState() below exists at all -
//nothing that depends on sysDirectories or userSettings can run until it resolves.
//
//As of Phase 9a this is the *only* platform instance this file has. Through Phase 8 there were two:
//this one for group A, and a second node-backed one for everything that was plain fs and therefore
//reachable from the renderer directly. The node backing now runs in the main process, so both
//halves are this object, and the 37 menu channels come through it as well - render.js no longer
//requires 'electron' at all.
var platform = createPlatform(createIpcBacking());

//Must run before either Quill instance below is constructed - scroll.js's whitelist (built from
//the `formats` option) is what makes 'footnote'/'footnoteBody' insertable at all, and Parchment has
//to know the blot/attributor exists before that whitelist can even name it.
registerFootnoteBlots();
registerScreenplayFormats();

var editorQuill = new Quill('#editor-container', {
  modules: {
    history: {
      userOnly: true
    },
    keyboard: {
      bindings: quillBindingsToDisable()
    }
  },
  placeholder: '',
  //footnote/footnoteBody are editor-only, deliberately absent from notesQuill's own list below - a
  //footnote pasted into notes degrades to literal "[^N]" text instead (see setUpQuills), since a
  //note has no chapter of its own for the body to belong to.
  //The screenplay formats are editor-only too, and absent from notesQuill's list for the same
  //reason: a script pasted into notes degrades to plain paragraphs.
  formats: ['bold', 'italic', 'strike', 'underline', 'blockquote', 'header', 'align', 'list', 'indent', 'footnote', 'footnoteBody', 'footnoteBodyCont'].concat(SCREENPLAY_FORMATS)
});

//Quill's own Enter handler is added unconditionally after the named `options.bindings` loop (see
//keyboard.js's constructor), which is why quillBindingsToDisable() cannot reach it - this has to be
//unshifted directly onto the bindings array instead. Attached once, here, rather than from
//setUpQuills(): unlike the formatting shortcuts, this one isn't tagged with a warewoolfAction, so
//re-running the block that attaches it would stack a duplicate on every rebind.
editorQuill.keyboard.bindings[13] = editorQuill.keyboard.bindings[13] || [];
editorQuill.keyboard.bindings[13].unshift(footnoteEnterBinding(editorQuill));

attachFootnoteClipboard(editorQuill);

//Quill 1.x gives its contenteditable root no role and no name, so a screen reader lands in the
//manuscript and hears only "editable" - not what it is editing. Named here, once, on the root
//element Quill owns: the manuscript by a fixed label, the notes by the sidebar heading that
//already says whether these are chapter notes or project notes (see refreshNotesDisplay), so the
//two stay one text. aria-multiline is what turns "text box" into "document" for a reader's
//navigation: Enter makes a paragraph here, it does not submit anything.
function describeEditor(quill, labelOrHeadingId, byHeading){
  quill.root.setAttribute('role', 'textbox');
  quill.root.setAttribute('aria-multiline', 'true');
  quill.root.setAttribute(byHeading ? 'aria-labelledby' : 'aria-label', labelOrHeadingId);
}

describeEditor(editorQuill, 'Manuscript');

var notesQuill = new Quill('#notes-editor', {
  modules: {
    history: {
      userOnly: true
    },
    keyboard: {
      bindings: quillBindingsToDisable()
    }
  },
  placeholder: 'Notes...',
  formats: ['bold', 'italic', 'strike', 'underline', 'blockquote', 'header', 'align', 'list', 'indent']
});

describeEditor(notesQuill, 'notes-header', true);

//notesQuill's own `formats` above has no 'footnote' entry, so a pasted marker would otherwise be
//silently dropped by scroll.js's whitelist check - the writer loses characters with no indication.
//Degrading it to the literal reference text instead is what a writer would have typed by hand.
notesQuill.clipboard.addMatcher('sup.ww-fnref', function(node, delta){
  var Delta = Quill.import('delta');
  return new Delta().insert('[^' + (node.getAttribute('data-n') || '') + ']');
});

//Quill binds Ctrl+B/I/U itself, and those three are in the Shortcuts popup's list like every other
//formatting shortcut - so they have to be rebindable, which means Quill's own copies have to go.
//A binding named in Quill's defaults and given a falsy value here is skipped when its keyboard
//module is built (see Keyboard's constructor), which is the only supported way to drop one: there
//is no removeBinding() in Quill 1.x. quill-utils.js adds all three back from the writer's own
//bindings, along with the rest of the formatting shortcuts.
function quillBindingsToDisable(){
  return { bold: null, italic: null, underline: null };
}

var project = newProject();

//The keyboard shortcuts in force: the defaults from models/shortcuts.js with the writer's saved
//overrides over them. Replaced wholesale when a writer saves a change from the Shortcuts popup -
//keybindings.js reads it through a getter on every keypress, so nothing there needs re-registering,
//while Quill's own bindings do have to be re-applied (see applyShortcutChanges below).
var shortcutBindings = resolveShortcuts(null);

//The automatic substitutions in force - smart quotes, em dashes and the rest. Same shape and same
//reasoning as shortcutBindings above: the defaults with the writer's saved changes over them,
//replaced wholesale when Settings is saved, and read through a getter by the two editors so
//nothing has to be re-attached when it changes. Empty while the master switch is off, which is how
//"substitute nothing" is said to controllers/autocorrect.js.
var autocorrectRules = resolveAutocorrect(null);

//Populated by loadPlatformState() below, once getAppPaths()/getFileRequestedOnOpen() resolve.
//Nothing above this line needs them; everything below runs from inside functions and reads these by
//closure, not at define-time, so it does not matter that they start out undefined.
var sysDirectories, fileRequestedOnOpen, userSettings, platformInfo;

//Exposed for testing only - nothing in the app itself reads this module's exports, since it's
//loaded as a plain <script> tag rather than required. `ready` is how a caller (render.test.js's
//freshRender()) waits for loadPlatformState() below to populate the rest of this object - project,
//userSettings, and the handful of chapter/reference/trash functions that are the most bug-prone and
//highest-value part of this file to unit test directly - since require() itself cannot wait on it.
//The rejection handler is not optional decoration. Everything below this line runs from inside
//loadPlatformState(), so a failure anywhere in it - a platform command that rejects, unreadable
//user settings, a throw out of initialize() - used to surface as an unhandled promise rejection and
//nothing else: a window with two empty editors, no keybindings, no menu, and no indication that
//anything had gone wrong. That is the silence platform.js's rule 5 exists to prevent. Reported to
//the reader instead, and re-thrown so `ready` still rejects for a test that asserts on it.
module.exports.ready = loadPlatformState().catch(function(err){
  reportStartupFailure(err);
  throw err;
});

//A good many functions in this file became async in Phase 4, and several of them are called by
//things that drop the return value on the floor: a menu channel, a keybinding, a file dialog's
//callback, an autosave timer. A rejection out of one of those has nowhere to go and would be an
//unhandled rejection with nothing on screen and nothing in the log - which is the silence
//platform.js's rule 5 exists to prevent.
//
//Only the rejection is caught. A synchronous throw is left to propagate exactly as it did before
//any of this was async, so nothing that used to fail loudly starts failing quietly instead.
function detached(fn){
  return function(){
    var result = fn.apply(this, arguments);

    if(result && typeof result.then === 'function')
      result.catch(reportDetachedFailure);

    return result;
  };
}

function reportDetachedFailure(err){
  require('./components/controllers/error-log').logError(err);
}

//Kept out of loadPlatformState()'s own try/catch reasoning: this must not itself be able to throw
//past the handler above, so it swallows a failure to report rather than replacing one unhandled
//rejection with another.
function reportStartupFailure(err){
  //Logged first, since the popup below is the part most likely to fail on a badly broken boot.
  try{
    require('./components/controllers/error-log').logError(err);
  }
  catch(logErr){
    console.log(logErr);
  }

  try{
    require('./components/views/startup-error_display')(err);
  }
  catch(displayErr){
    console.log(displayErr);
  }
}

async function loadPlatformState(){
  sysDirectories = await platform.getAppPaths();
  //The four modules that are handed a platform rather than holding one. They used to be handed a
  //second, node-backed instance built here out of sysDirectories and an OS keystore reached over
  //three sendSync channels; groups B/C/D were plain fs, so the renderer could just do the work. It
  //cannot any more, and does not need to: the same commands arrive at the same node backing, one
  //process over. Nothing in the renderer derives a key, seals a secret, or writes credentials.json,
  //and now nothing in it opens a file either.
  require('./components/controllers/error-log').setPlatform(platform);
  newProject.setPlatform(platform);
  newChapter.setPlatform(platform);
  getUserSettings.setPlatform(platform);
  fileRequestedOnOpen = await platform.getFileRequestedOnOpen();
  platformInfo = await platform.getPlatform();

  userSettings = await getUserSettings(sysDirectories.userData + "/user-settings.json").load();
  shortcutBindings = resolveShortcuts(userSettings.keyboardShortcuts);
  autocorrectRules = resolveAutocorrectSetting();
  //Whatever a writer ticked in the Dictionaries dialog last time - an empty array means "whatever
  //the app ships as default", which is exactly what an empty selectedDictionaries already falls back
  //to inside getSpellchecker().
  setSelectedDictionaries(userSettings.spellcheckDictionaries);
  await migrateLegacyCredential();

  await initialize();

  //Wires up every keyboard shortcut that is not a menu item - see keybindings.js for the dispatch
  //itself. context.project is a getter, not the object directly, because createNewProject() below
  //replaces it with a brand new one; capturing it here would leave every shortcut acting on the
  //project this app started with rather than whatever project is actually open. userSettings is
  //held directly rather than through a getter - unlike `project` it is never reassigned - which is
  //exactly why this call has to happen here rather than at this file's true top level: userSettings
  //does not exist yet until the two lines above it in this function have run.
  var unregisterKeybindings = registerKeybindings({
    getProject: function(){ return project; },
    //Read on every keypress rather than captured here, for the same reason getProject is a getter:
    //this whole object is replaced when a writer rebinds something.
    getShortcuts: function(){ return shortcutBindings; },
    userSettings: userSettings,
    editorQuill: editorQuill,
    notesQuill: notesQuill,
    //Wrapped rather than passed straight through: keybindings.js calls these from a keydown
    //listener and never looks at what they return, and three of them (both chapter-navigation
    //shortcuts and the notes toggle) are async now. See detached() above.
    actions: {
      moveChapUp: moveChapUp,
      moveChapDown: moveChapDown,
      changeChapterTitle: changeChapterTitle,
      displayPreviousChapter: detached(displayPreviousChapter),
      displayNextChapter: detached(displayNextChapter),
      jumpToReference: detached(jumpToReference),
      togglePanelDisplay: togglePanelDisplay,
      toggleChapterNotes: detached(toggleChapterNotes),
      updatePanelDisplays: updatePanelDisplays,
      increaseFontSizeSetting: increaseFontSizeSetting,
      decreaseFontSizeSetting: decreaseFontSizeSetting,
      increaseEditorWidthSetting: increaseEditorWidthSetting,
      descreaseEditorWidthSetting: descreaseEditorWidthSetting
    }
  });

  //The keybindings above are now registered, and so is everything else this file subscribes to
  //through platform.on() (the per-menu-channel listeners and the file-opened-from-outside handler,
  //both further down this file but run in the first synchronous pass through it - well before this
  //async function ever got here). index.js's close guard only hands a window close to this renderer
  //once this fires, so nothing above may still be pending when it does.
  await platform.notifyRendererReady();

  Object.assign(module.exports, {
    project,
    userSettings,
    editorQuill,
    notesQuill,
    moveChapUp,
    moveChapDown,
    moveToTrash,
    deleteChapter,
    verifyToDelete,
    restoreFromTrash,
    updateFileList,
    displayChapterByIndex,
    addNewChapter,
    addImportedChapter,
    changeChapterTitle,
    splitChapter,
    editorHasFocus,
    editorIsVisible,
    editorMode,
    displayPreviousChapter,
    displayNextChapter,
    jumpToReference,
    scriptPageSession,
    _unregisterKeybindings: unregisterKeybindings
  });
}

//Versions up to 2.2.1 kept the saved email password inside user-settings.json, encrypted with a
//key that shipped in the packaged source. This runs on every launch, on real machines, and lifts
//it out: migrateLegacyCredential decrypts it with that old key and re-seals it under whatever this
//machine can actually offer, entirely natively - the recovered password never crosses back - and
//clearing the settings field afterward is this file's job, since this file owns the settings.
//
//The two flags are not the same question, and treating them as one loses a case:
//
//  recognized - the field held a pre-2.2.2 blob. It is dead now either way, so clear it. A blob
//               that decrypts to nothing (a 2.2.1 writer who ticked "remember" with an empty
//               password field) is recognized but not migrated, and the code this replaced cleared
//               the field for them too. Keying the clear off `migrated` instead would leave that
//               blob sitting there, retried on every launch, forever, saying nothing.
//  migrated   - a password was actually recovered and re-sealed.
//
//Failures are logged and swallowed, exactly as they were when this was a try/catch inside the
//credential store: a broken keystore must not stop the app from starting. Swallowing also leaves
//the legacy blob where it is, so the next launch tries again rather than destroying the writer's
//only copy of the password - which is what the old code did when the re-save failed.
async function migrateLegacyCredential(){
  try{
    var result = await platform.migrateLegacyCredential({
      service: 'email',
      legacyBlob: userSettings.senderPass
    });

    if(!result.recognized)
      return;

    userSettings.senderPass = null;
    await userSettings.save();
  }
  catch(err){
    require('./components/controllers/error-log').logError(err);
  }
}

async function initialize(){
  setUpQuills();
  applyUserSettings();
  await loadInitialProject();
}

async function loadInitialProject(){
  //Load requested project, last project opened, or if none logged, load example project, and if example gone, create new project
  const exampleFilename = "Frankenstein.woolf";
  const bundledExampleDir = sysDirectories.app + "/examples/Frankenstein";
  const bundledExample = bundledExampleDir + "/" + exampleFilename;
  const writableExampleDir = sysDirectories.userData + "/Projects/Frankenstein";
  const writableExample = writableExampleDir + "/" + exampleFilename;

  //(Phase 9b) These four were the renderer's last `fs` calls, and the last thing in it that opened
  //the filesystem at all. pathExists (group E) already existed; awaiting it here is the whole
  //change. The chain stays an if/else-if - the checks are ordered by preference, not merely
  //grouped, and each one must not run when an earlier branch already matched: an eager
  //Promise.all() of all four would stat the example projects on every launch, and worse, would ask
  //the main process about paths built from a userSettings that a failed earlier branch may have
  //left stale. Sequential `await` in the conditions preserves exactly the old short-circuit.
  if(fileRequestedOnOpen != null && await platform.pathExists({ path: fileRequestedOnOpen })){
    await setProject(fileRequestedOnOpen);
    userSettings.lastProject = fileRequestedOnOpen;
  }
  else if(userSettings.lastProject != null && await platform.pathExists({ path: userSettings.lastProject }))
    await setProject(userSettings.lastProject);
  else if(await platform.pathExists({ path: writableExample })){
    await setProject(writableExample);
    userSettings.lastProject = writableExample;
  }
  else if(await platform.pathExists({ path: bundledExample })){
    //The bundled copy lives inside the installed app directory (e.g. /usr/lib/... on a Linux
    //package install), which a normal user account can't write back to - editing it and letting
    //autosave or a manual save run against it in place always fails with EACCES. Copy it out to
    //userData once on first launch and open that copy instead, so the example is actually editable.
    var materialized = await platform.materializeBundledProject({
      bundledDir: bundledExampleDir,
      writableDir: writableExampleDir,
      filename: exampleFilename
    });

    //Closes the open finding recorded in upgrade-and-isolation-plan.md. When the copy fails, the
    //example is opened from the install directory instead - which is exactly the read-only case the
    //copy exists to avoid, and it used to be indistinguishable from a writable one, so every later
    //save died with EACCES in silence. Flagged instead, so Ctrl+S offers Save As the way it does for
    //the Help doc. Handed to setProject() rather than set afterwards - see its own comment for why
    //that ordering is load-bearing.
    if(materialized.error)
      require('./components/controllers/error-log').logError(
        new Error('Could not copy the bundled example project into userData ('
          + materialized.error.code + '): ' + materialized.error.message
          + ' - opening it read-only instead.'));

    await setProject(materialized.path, !materialized.writable);

    userSettings.lastProject = project.directory + project.filename;
  }
  else {
    //Start new project
    createNewProject();
  }
}

function setUpQuills(){
  applyEditorShortcuts();
  applyQuillShortcuts(notesQuill, shortcutBindings);
  //Enter, Shift+Enter, Tab and Shift+Tab for a script. Attached once: each asks editorMode() when
  //it fires and hands the key back to Quill while the editor shows prose. The autocomplete's own
  //keys go on first, so an open suggestion box takes Enter and Tab before the element cycle does.
  attachScreenplayKeys(editorQuill, editorMode);
  //Typing goes on before the autocomplete so a line made a heading on its "INT. " is one when the
  //suggestion list looks at it. The list itself is a Settings switch, read on every refresh.
  attachScreenplayTyping(editorQuill, editorMode);
  attachAutocomplete(editorQuill, editorMode, function(){ return userSettings.screenplayAutocomplete !== false; },
    function(){ return project.screenplayNames; });
  //Attached once and never re-attached: unlike Quill's own bindings, these read the rules through
  //the getter below on every keystroke, so a change in Settings takes effect on the next character
  //typed. The returned detach functions are dropped because both editors live as long as the
  //window does - there is nothing here to tear down.
  attachAutocorrect(editorQuill, getAutocorrectRules);
  attachAutocorrect(notesQuill, getAutocorrectRules);
  disableTabbingToEditors();
}

function getAutocorrectRules(){
  return autocorrectRules;
}

//The master switch is folded in here rather than checked on every keystroke: with it off there are
//simply no rules, which is the same thing said in the shape controllers/autocorrect.js already
//understands. The individual rules a writer chose are left in user settings untouched, so turning
//it back on restores them rather than starting from the defaults.
function resolveAutocorrectSetting(){
  return userSettings.autocorrectEnabled ? resolveAutocorrect(userSettings.autocorrect) : {};
}

//What the Shortcuts popup calls when a writer saves a change. `overrides` is only what differs from
//the defaults (see shortcuts.js diffFromDefaults), which is exactly what gets stored.
//
//The two editors need their bindings rebuilt because Quill owns those; nothing else does, since
//keybindings.js reads the map on every keypress.
function applyShortcutChanges(overrides){
  userSettings.keyboardShortcuts = overrides;
  shortcutBindings = resolveShortcuts(overrides);
  applyEditorShortcuts();
  applyQuillShortcuts(notesQuill, shortcutBindings);
  return userSettings.save();
}

function disableTabbingToEditors(){
  var editors = document.getElementsByClassName("ql-editor");
  for(let i=0; i < editors.length; i++){
    editors[i].tabIndex = -1;
  }
}

function applyUserSettings(){
  updateFontSize();
  updateFonts();
  updateLineHeight();
  if(userSettings.typewriterMode)
    enableTypewriterMode(editorQuill)
  updateEditorWidth();
  updatePanelDisplays();
  //Wrapped: the autosave timer never looks at what its callback returns, and saving is asynchronous
  //now - see detached().
  autosaver.initiateAutosave(userSettings.autosaveIntMinutes, detached(autosaveProject));
  setDarkMode();
  if(userSettings.showBattery && platformInfo.platform == 'linux')
    showBattery();
}

function updateFontSize(){
  document.documentElement.style.setProperty('--main-font-size', userSettings.fontSize + 'pt');
  document.documentElement.style.setProperty('--dialog-font-size', userSettings.fontSize + 'pt');
  document.documentElement.style.setProperty('--dialog-font-size-small', (userSettings.fontSize - 2) + 'pt');
  document.documentElement.style.setProperty('--dialog-heading-size', (userSettings.fontSize + 2) + 'pt');
}

//The two typeface settings, resolved from the ids in user settings to the font-family stacks
//index.css's --font-editor/--font-sidebar carry. Kept apart from updateFontSize() above because
//the two are changed from different places - size by the Ctrl+/Ctrl- shortcuts, face only from
//Settings - and neither needs to redo the other's work.
//
//resolveFontStack answers with the default face for an id it does not recognize, so there is
//nothing to check here: whatever is in userSettings, both properties end up holding a real stack.
function updateFonts(){
  document.documentElement.style.setProperty('--font-editor', resolveFontStack(userSettings.editorFont));
  document.documentElement.style.setProperty('--font-sidebar', resolveFontStack(userSettings.sidebarFont));
}

//The manuscript's line spacing, resolved from the id in user settings to the css value
//index.css's --line-height-editor carries. Its own function alongside updateFonts() rather than
//part of it because they are separate settings that happen to be changed from the same dialog -
//nothing says a later version cannot put spacing on a shortcut the way font size already is.
//
//resolveLineHeight answers with the default spacing for an id it does not recognize, so there is
//nothing to check here: whatever is in userSettings, the property ends up holding a real value.
function updateLineHeight(){
  document.documentElement.style.setProperty('--line-height-editor', resolveLineHeight(userSettings.editorLineHeight));
}

function updateEditorWidth(){
  document.documentElement.style.setProperty('--editor-width', userSettings.editorWidth + '%');
  document.documentElement.style.setProperty('--sidebar-width', ((100 - userSettings.editorWidth) / 2) + "%");
  document.documentElement.style.setProperty('--sidebar-width-double-view', (100 - userSettings.editorWidth) + "%");
}

function setDarkMode(){
  platform.setTheme({ mode: userSettings.darkMode }).catch(function(err){
    require('./components/controllers/error-log').logError(err);
  });
}

//Anything living inside the installed app directory is shipped with the app, not the writer's to
//edit: the Help doc, the bundled Frankenstein example, and whatever a later release adds beside
//them. On a packaged install that directory is Program Files or the app bundle, so a save against
//it dies with EACCES - and running from source it is this repository, where a save silently edits
//the tracked file that ships to everyone.
//
//That was reachable three ways, all of which decided read-only-ness by not deciding it. Opening the
//Help doc through File > Open Project loaded it writable AND recorded it as lastProject, so every
//launch afterwards reopened it writable; a .woolf double-clicked in the file manager took the same
//route; and loadInitialProject's lastProject branch called setProject with no `readOnly` at all.
//The bundled-example branch guarded it and nothing else did.
//
//Lowercased on both sides because the install path arrives from app.getPath and the project path
//from a dialog or a settings file, and Windows does not agree with itself about case. Two
//directories differing only in case would be conflated on Linux, which is not a real layout, and
//errs toward read-only if it ever happened.
function isInsideInstallDirectory(filepath){
  if(filepath == null || sysDirectories == null || sysDirectories.app == null)
    return false;

  var installDir = normalizeSlashes(sysDirectories.app).replace(/\/+$/, '') + '/';

  return normalizeSlashes(filepath).toLowerCase().indexOf(installDir.toLowerCase()) === 0;
}

//`readOnly` has to be an argument rather than something the caller sets afterward, and that is not
//a convenience. loadFile() clears the flag on every load, and convertLegacyProject() below ends in
//an unconditional project.saveFile() - so a caller that opened a read-only copy and set the flag on
//the way back would already have written to it. That is how the bundled example, opened from the
//install directory because its copy out to userData failed, was saved over before anything knew it
//was read-only.
//
//Omitting it now means "decide from where the file is" rather than "writable": a caller that knows
//better (the bundled example, which knows whether its copy out to userData succeeded) still says
//so explicitly, and a caller that has no opinion gets the safe answer instead of the unsafe one.
async function setProject(filepath, readOnly){
  if(filepath && filepath != null){
    var missingChaps = await project.loadFile(filepath);
    if(await projectFailedToLoad(filepath))
      return;
    //Set before anything downstream can write. Nothing else in this function may run first.
    project.isReadOnly = readOnly === undefined
      ? isInsideInstallDirectory(filepath)
      : readOnly === true;
    if(missingChaps.length > 0){
      console.log('could not find all chapters.');
      const promptForMissingPups = require('./components/views/missing-pups_display');
      await promptForMissingPups(project, function(resp){
        if(resp == 'save')
          setProject(filepath, readOnly).catch(reportDetachedFailure);
        else
          createNewProject();
      });
    }
    else{
      await convertLegacyProject();
      await displayProject();
    }
  }
}

//Every path that opens a project file runs its result through this. Returns true when the file
//could not be read at all - truncated by a power loss mid-save, or simply not a .woolf - in which
//case the failure has already been dealt with here and the caller should stop rather than go on to
//display a project that is not there.
async function projectFailedToLoad(filepath){
  if(!project.loadError)
    return false;

  var loadError = project.loadError;

  //loadFile() assigns the parsed file onto the project before it walks the chapter lists, so a
  //failure partway through leaves chapters that were never turned into chapter objects behind on
  //it. Start from a clean project rather than trying to display a half-loaded one.
  project = newProject();
  project.initNotesChap();
  await displayProject();

  const reportProjectLoadFailure = require('./components/views/project-load-error_display');
  reportProjectLoadFailure(filepath, loadError);
  return true;
}

//Runs on every setProject(), and ends in an unconditional save - so opening any project writes its
//.woolf back out, whether or not there was anything legacy to convert. That is longstanding
//behaviour, left as it is; what changes here is that the write is now awaited, so the project is on
//disk before the UI is drawn from it. A read-only project (the Help doc, or a Frankenstein example
//whose copy out to userData failed) is refused by saveFile()'s own guard and simply returns false.
async function convertLegacyProject(){
  //Nothing here can be done to a project that cannot be written to, and the two conversions below
  //write through chapter.js rather than project.saveFile() - so the read-only guard in
  //project.saveFile() does not cover them. Without this, opening the bundled example out of the
  //install directory (the fallback taken when its copy to userData fails) would attempt a chapter
  //write per legacy chapter, each one an EACCES swallowed into the log.
  if(project.isReadOnly)
    return;

  //Convert legacy notes from v2.1 and before
  if(project.notes){
    project.notesChap.notes = project.notes;
    await project.notesChap.saveNotesFile();
  }

  //Convert legacy chapters from v1.1 and before
  for(let i = 0; i < project.chapters.length; i++){
    let chap = project.chapters[i];
    if(chap.filename.includes('.pup')){
      chap.contents = await chap.getFile();
      await chap.saveFile();
      chap.contents = null;
    }
  }
  await project.saveFile();
}

async function displayProject(){
  //The one place that already knows the project changed, whether it was opened (setProject) or
  //created fresh (createNewProject) - both funnel through here.
  setProjectWords(project.projectDictionary);
  updateFileList();
  updateTitleBar();
  await refreshNotesDisplay();
  await displayInitialChapter();
  await setWordCountOnLoad();
  editorQuill.focus();
  editorQuill.setSelection(project.textCursorPosition);
  scrollChapterListToActiveChapter();
}

async function setWordCountOnLoad(){
  const { getTotalWordCount } = require('./components/controllers/wordcount');
  project.wordCountOnLoad = await getTotalWordCount(project);
}

//Each script's page estimate as it was when it first came into the editor this session - the
//pages counterpart of wordCountOnLoad, for Word Count's session figure. Per script rather than per
//project, keyed by the chapter itself, because a project can hold more than one .fountain (an
//import beside the starter script does that) and the session has to be measured against the one
//being shown: measured against the project's first script, an empty starter, the whole of an
//imported script read as this session's writing. A script cannot be written in before it is
//shown, so its first showing is the right moment; opening a project makes new chapter objects, so
//nothing carries over between projects.
var scriptPagesOnOpen = new WeakMap();

function recordScriptPagesOnOpen(chap, contents){
  if(scriptPagesOnOpen.has(chap))
    return;

  const { estimatePages, deltaToElements } = require('./components/controllers/fountain');
  scriptPagesOnOpen.set(chap, estimatePages(deltaToElements(contents)).exact);
}

//What Word Count shows for the script in the editor: its estimate now, and the figure it opened at.
function scriptPageSession(){
  return {
    pages: scriptPageEstimate(),
    pagesOnLoad: scriptPagesOnOpen.get(project.getActiveChapter()) || 0
  };
}

function updateFileList(){
  renderChapterList(project, {
    onSelect: selectChapterFromList,
    onRename: changeChapterTitle,
    onSelectScene: selectScene,
    onRenameScene: changeSceneTitle
  }, sceneListForSidebar());
}

//A click from the sidebar loads the chapter, and that finishes asynchronously - after the file has
//been read - by rebuilding every row in the list. A double-click fires both of its clicks before
//the rename it means, so those rebuilds were still on their way when the rename box went into the
//row, and tore it back out again a moment later: the box flashed up and disappeared before a title
//could be typed into it. Selections made from the list are chained here so changeChapterTitle()
//below can wait for them to be over first. A failed load is reported like any other detached
//failure (nothing looks at what a click returns) and then treated as finished, since it is over
//either way and the next click needs a chain that still resolves.
var pendingListSelections = 0;
var listSelectionsSettled = Promise.resolve();

function selectChapterFromList(ind){
  return trackListSelection(displayChapterByIndex(ind));
}

function trackListSelection(selection){
  pendingListSelections++;
  listSelectionsSettled = listSelectionsSettled.then(function(){
    return selection.catch(reportDetachedFailure);
  }).then(function(){
    pendingListSelections--;
  });

  return selection;
}

//Each editor keeps an undo history per document it shows - see undo-histories.js.
var editorHistories = createUndoHistories(editorQuill);
var notesHistories = createUndoHistories(notesQuill);

//Puts a document into one of the two editors, `owner` being the chapter (or the project's notes
//chapter) it belongs to. A load is not an edit, so it goes in with 'api', and the undo history has
//to go with the document it was recorded in - by hand, because both editors keep Quill's history in
//userOnly mode. That records nothing for an 'api' change and transforms the stack against it
//instead, and against a load, which replaces the whole document, every deletion still waiting to be
//undone became an insert at the end of the new one: Ctrl+Z in the chapter just opened put the text
//deleted from the last one onto its foot, as a user edit to be saved with it. The history the
//document had when it was last shown comes back with it, if its text is still what it was then.
function loadIntoEditor(quill, contents, owner){
  var histories = quill === notesQuill ? notesHistories : editorHistories;
  histories.load(owner, function(){
    quill.setContents(contents, 'api');
  });
}

//The same for a script, which goes in through its HTML rather than setContents.
function loadScriptIntoEditor(contents, owner){
  editorHistories.load(owner, function(){
    loadScreenplayDelta(editorQuill, contents);
  });
}

async function displayChapterByIndex(ind){
  clearCurrentChapterIfUnchanged();
  ind = parseInt(ind);

  //An index past the last chapter stays on the last chapter; null means every chapter has been
  //permanently deleted, so clear the editor the same way deleteChapter() already does for that
  //case rather than trying to display something that is not there.
  var loc = chapterList.clampedLocator(project, ind);

  if(loc == null){
    project.activeChapterIndex = 0;
    editorQuill.disable();
    loadIntoEditor(editorQuill, getEmptyDelta());
    applyEditorMode();
    updateFileList();
    return;
  }

  project.activeChapterIndex = chapterList.toCombinedIndex(project, loc);

  //The mirror of the disable() above. Emptying a project disables the editor, and nothing on the
  //load path used to turn it back on again - so opening a project that did have chapters, after
  //deleting every chapter of the last one, left the reader looking at their book unable to type a
  //word into it, with nothing short of adding a chapter or restarting to get out of it.
  editorQuill.enable();

  var chap = chapterList.resolve(project, loc);

  var contents;
  if(chap.contents != undefined && chap.contents != null){
    contents = chap.contents;
  }
  else{
     contents = await chap.getFile();
  }

  var correctNotesChap = userSettings.displayChapNotes ? chap : project.notesChap;
  var notes;
  if(correctNotesChap.notes != undefined && correctNotesChap.notes != null){
    notes = correctNotesChap.notes;
  }
  else {
    //getNotesContentOrFile() rather than getNotesFile(), because a chapter that has just been
    //added and not yet saved has no filename to derive a notes filename from. Asking for the file
    //anyway threw inside the platform layer and logged an error on every Ctrl+N, and again on
    //every chapter change afterwards while the new chapter stayed unsaved.
    let savedNotes = await correctNotesChap.getNotesContentOrFile();
    notes = savedNotes ? savedNotes : getEmptyDelta();
  }

  //The one place a document goes into the editor, so the one place its mode is applied: the
  //container class the screenplay CSS hangs on, and the load path. A script is loaded by building
  //its HTML rather than through setContents - see screenplay-editor.js for why.
  applyEditorMode();
  if(editorMode() === 'screenplay'){
    loadScriptIntoEditor(contents, chap);
    recordScriptPagesOnOpen(chap, contents);
  }
  else
    loadIntoEditor(editorQuill, contents, chap);
  refreshPageMarks();
  refreshFormatBlock();
  loadIntoEditor(notesQuill, notes, correctNotesChap);
  updateFileList();
  announceChapter(chap);
}

//Whether the editor is showing a screenplay or prose. A function of the active document - a
//.fountain chapter is a script, anything else is prose - and never a flag of its own, so nothing
//has to be told when a project changes. Project type is policy (what New Project creates, what the
//sidebar shows); this is mechanism. See docs/screenplay-plan.md, "The editor".
function editorMode(){
  var chap = project.getActiveChapter();
  return chap && newChapter.isFountainChapter(chap) ? 'screenplay' : 'prose';
}

//Whether the script in the editor is the project's script - the one in the Chapters list - which is
//what the scene keys are for. A .fountain document in Reference or Trash is the case this separates
//out: a block of scenes stashed or thrown away (cutScenes), or the script an import replaced
//(installScript). The editor still shows it as a script - that is what it is - but from there the
//chapter keys move, reorder, trash and rename it as one document, the way they treat any other
//document beside the script, rather than walking the scenes inside it. See docs/screenplay-plan.md,
//"One script".
function editingScript(){
  if(editorMode() !== 'screenplay')
    return false;

  var loc = chapterList.activeLocator(project);
  return Boolean(loc) && loc.list === 'chapters';
}

//The estimated page turns drawn in a script - screenplay-editor.js's markEstimatedPages. Redrawn
//after a load, on the same debounce as the Scenes list after a keystroke, and when Settings
//close, since the marks are a Settings switch (screenplayPageMarks). Prose clears them.
function refreshPageMarks(){
  markEstimatedPages(editorQuill, editorMode() === 'screenplay' && userSettings.screenplayPageMarks !== false);
}

function applyEditorMode(){
  var mode = editorMode();
  document.getElementById('editor-container').classList.toggle('screenplay', mode === 'screenplay');

  //The prose headings and the screenplay elements share Ctrl+1..6, so which set Quill holds
  //follows the mode - rebuilt only when it changes, not on every chapter.
  if(mode !== shortcutsAppliedFor)
    applyEditorShortcuts();

  syncAppMenu(mode);

  //Prose has no element to show, so this is what takes the Format block away again; for a script
  //it reads the document being replaced, which is why displayChapterByIndex calls it a second time
  //once the new one is in. Both land before the browser paints, so the stale reading is never seen.
  refreshFormatBlock();
}

//The Format block at the foot of the notes panel (views/format_display.js): what the line the
//caret is on is, while the editor is showing a script. The caret is the editor's own while it has
//one and the remembered position otherwise, so clicking into the notes or the sidebar leaves the
//block saying what the writer was last on rather than blanking - and the remembered position is
//clamped, since it outlives the document it was taken in.
function refreshFormatBlock(){
  if(editorMode() !== 'screenplay'){
    showElementFormat(null);
    return;
  }

  var range = editorQuill.getSelection();
  var index = range ? range.index : (project.textCursorPosition || 0);
  var found = editorQuill.getLine(Math.min(index, Math.max(editorQuill.getLength() - 1, 0)));

  showElementFormat(found && found[0] ? elementOf(found[0]) : null);
}

//The application menu is the host's (app-menu.js, through index.js), and follows the project and
//the document the same way the shortcuts above do: Word Count reads Page Count for a screenplay
//project, the manuscript conversions are disabled for one, the chapter tools while a script is
//showing. Told only when either changes - a rebuild per chapter would be waste. The blocked-action
//messages below stay as the answer for a command that reaches here anyway.
var menuModeSent = null;

function syncAppMenu(documentMode){
  var projectMode = project.isScreenplay() ? 'screenplay' : 'novel';
  var key = projectMode + '/' + documentMode;
  if(key === menuModeSent)
    return;

  menuModeSent = key;
  platform.setMenuMode({ project: projectMode, document: documentMode }).catch(function(err){
    require('./components/controllers/error-log').logError(err);
  });
}

//The manuscript editor's Quill-owned shortcuts, for the mode it is in. shortcutsAppliedFor is what
//lets applyEditorMode skip the rebuild when nothing changed; a rebind from the Shortcuts popup
//comes through here too, whatever the mode.
var shortcutsAppliedFor = null;

function applyEditorShortcuts(){
  shortcutsAppliedFor = editorMode();
  applyQuillShortcuts(editorQuill, shortcutBindings, shortcutsAppliedFor);
}

//Says which chapter the manuscript now shows, for a screen reader. Changing chapters from inside
//an editor (Ctrl+Up/Down, the menu) swaps the whole text under the caret, and nothing a
//reader is listening to says so: focus has not moved, and the editor's name has not changed. The
//polite live region in index.html is told the title, and a reader speaks it once the writer
//stops typing. Skipped while focus is in the sidebar itself, where the listbox's active
//descendant already announces the row it moved to - said twice, it would be noise.
function announceChapter(chap){
  var announcer = document.getElementById('chapter-announcer');
  var sidebar = document.getElementById('chapter-list-sidebar');
  if(!announcer || sidebar.contains(document.activeElement))
    return;

  announcer.textContent = chap.title != '' ? chap.title : '(untitled)';
}

function updateTitleBar(){
  //Says so for a read-only project, so it isn't a surprise that Ctrl+S opens Save As rather than
  //saving in place.
  document.title = "Warewoolf - " + (project.filename != "" ? project.filename : "unsaved project")
    + (project.isReadOnly ? " (read-only)" : "");
}

async function refreshNotesDisplay(){
  var notesHeader = document.getElementById('notes-header');

  if(userSettings.displayChapNotes){
    var activeChapter = project.getActiveChapter();
    let savedNotes = activeChapter ? await activeChapter.getNotesContentOrFile() : null;
    let currentNotes = savedNotes ? savedNotes : getEmptyDelta();
    loadIntoEditor(notesQuill, currentNotes, activeChapter);

    notesHeader.innerText = 'Chapter Notes';
  }
  else{
    let savedNotes = await project.notesChap.getNotesContentOrFile();
    let currentNotes = savedNotes ? savedNotes : getEmptyDelta();
    loadIntoEditor(notesQuill, currentNotes, project.notesChap);

    notesHeader.innerText = 'Project Notes';
  }
}

function getEmptyDelta(){
  return {"ops":[{"insert":"\n"}]};
}

async function displayInitialChapter(){
  await displayChapterByIndex(project.activeChapterIndex);
}

function togglePanelDisplay(p){
  if(p == 1)
    userSettings.displayChapList = !userSettings.displayChapList;
  else if(p == 2)
    userSettings.displayEditor = !userSettings.displayEditor;
  else if(p == 3)
    userSettings.displayNotes = !userSettings.displayNotes;

  userSettings.save();

  updatePanelDisplays();
}

function updatePanelDisplays(){
  var chapList = document.getElementById('chapter-list-sidebar');
  var writingField = document.getElementById('writing-field');
  var notes = document.getElementById('project-notes');

  removeSpecialDisplayClasses(chapList);
  removeSpecialDisplayClasses(writingField);
  removeSpecialDisplayClasses(notes);

  var a = userSettings.displayChapList;
  var b = userSettings.displayEditor;
  var c = userSettings.displayNotes;

  if(a)
    chapList.classList.add('visible');
  if(b)
    writingField.classList.add('visible');
  if(c)
    notes.classList.add('visible');

  if(a && b && c){
    editorQuill.focus();
  }
  else if(a && b && !c){
    chapList.classList.add('sidebar-double-view');
    editorQuill.focus();
  }
  else if(a && !b && c){
    //Not sure here
    chapList.classList.add('sidebar-double-view');
    notes.classList.add('sidebar-notes-paired-with-chaps-view');
    notesQuill.focus();
  }
  else if(!a && b && c){
    notes.classList.add('sidebar-double-view');
    editorQuill.focus();
  }
  else if(a && !b && !c){
    chapList.classList.add('sidebar-single-view');
    chapList.focus();
  }
  else if(!a && b && !c){
    writingField.classList.add('writing-field-single-view');
    editorQuill.focus();
  }
  else if(!a && !b && c){
    notes.classList.add('sidebar-single-view');
    notesQuill.focus();
  }

}

function removeSpecialDisplayClasses(el){
  el.classList.remove('sidebar-single-view');
  el.classList.remove('sidebar-double-view');
  el.classList.remove('writing-field-single-view');
  el.classList.remove('sidebar-notes-paired-with-chaps-view');
  el.classList.remove('visible');
}

//User Actions

//In a script the same keys move between scenes - positions in the one document - rather than
//between documents, until the script runs out of scenes below the caret and they go on to the
//documents beside it. See docs/screenplay-plan.md, "Keyboard".
async function displayPreviousChapter(){
  if(editingScript()){
    jumpToScene(previousSceneStart(currentScenes(), project.textCursorPosition || 0));
    return;
  }

  if(project.activeChapterIndex > 0){
    await displayChapterByIndex(project.activeChapterIndex - 1);

    //Backing into the script from the reference document below it is the return trip of walking
    //off its last scene, so it lands where that walk left: on the last heading, not the top of a
    //document the writer has just come down the length of. A script with no headings yet has
    //nowhere else to go but the top.
    var scenes = editingScript() ? currentScenes() : [];
    var landing = scenes.length > 0 ? scenes[scenes.length - 1].index : 0;

    editorQuill.setSelection(landing);
    project.textCursorPosition = landing;
  }
}

async function displayNextChapter(){
  if(editingScript()){
    var nextScene = nextSceneStart(currentScenes(), project.textCursorPosition || 0);

    //Past the last scene the key leaves the script the way it leaves a chapter, so that holding it
    //down walks off the end of the script and into the reference documents beside it, rather than
    //stopping dead on the last heading.
    if(nextScene != null){
      jumpToScene(nextScene);
      return;
    }
  }

  if(!chapterList.isLastOfAll(project, chapterList.activeLocator(project))){
    await displayChapterByIndex(project.activeChapterIndex + 1);
    editorQuill.setSelection(0);
    project.textCursorPosition = 0;
  }

}

//The two ends of the Reference jump: where it was last pressed from, and where it last was inside
//Reference. Each is the chapter object rather than its locator, because everything the sidebar can
//do between one press and the next - adding a chapter above, moving a document, trashing one -
//moves a locator off the document it named while the object stays the document it is.
//
//Never cleared on a project change, and does not need to be: a chapter from a project that has been
//closed is in none of the new one's lists, so locatorOf answers null for it and the jump falls back
//exactly as it does for a document since deleted.
var referenceJump = { origin: null, reference: null };

//Ctrl+Alt+R, and the only shortcut that goes somewhere and comes back. Reference sits under every
//chapter or scene a project has, and the keys that reach it walk a row at a time - the length of a
//novel, or in a script the length of its scenes before the documents beside it even begin. This
//goes straight there: to the reference document it was last in, or the first one until it has been
//in any. Pressed again from inside Reference it returns to the document AND the caret position it
//left, so a look at the character bible costs two presses rather than two walks and a hunt back
//down the page for the line that was being written.
//
//The same key in both kinds of project. A screenplay's reference documents are prose, and they are
//the documents a novel keeps there too - see docs/screenplay-plan.md, "One script".
async function jumpToReference(){
  var here = chapterList.activeLocator(project);
  var leaving = Boolean(here) && here.list == 'reference';

  //Out and back are the same move with its two ends swapped. Each end is the remembered document,
  //while it is still in the project, and otherwise that end's default: the first reference document
  //on the way out, and the script or the first chapter on the way back.
  var remembered = leaving ? referenceJump.origin : referenceJump.reference;
  var target = spotOf(remembered) || (leaving ? defaultJumpOrigin() : firstReferenceSpot());

  //Nothing to jump to - a project with an empty Reference list, or one whose documents have all
  //been deleted out from under a jump already made. Better to stay put than to land on a stand-in.
  if(target == null)
    return;

  //Remembered before the move rather than after: this end is what the other press comes back to.
  var from = chapterList.resolve(project, here);
  if(from){
    var spot = { chap: from, caret: editorSelection().index };
    if(leaving)
      referenceJump.reference = spot;
    else
      referenceJump.origin = spot;
  }

  await displayChapterByIndex(chapterList.toCombinedIndex(project, target.locator));

  //A caret remembered from before the document was edited elsewhere - a Find and Replace pass, a
  //block of scenes cut out of the script - can be past the end of what is there now.
  var caret = Math.min(target.caret, Math.max(0, editorQuill.getLength() - 1));

  editorQuill.setSelection(caret);
  project.textCursorPosition = caret;
}

//A remembered end of the jump as somewhere to go now: where that document sits at this moment, or
//null once it is no longer in the project at all.
function spotOf(spot){
  var locator = spot ? chapterList.locatorOf(project, spot.chap) : null;
  return locator ? { locator: locator, caret: spot.caret } : null;
}

//The top of the first reference document - where the jump goes before it has been anywhere.
function firstReferenceSpot(){
  if(chapterList.listOf(project, 'reference').length == 0)
    return null;

  return { locator: { list: 'reference', index: 0 }, caret: 0 };
}

//Where the trip back goes with no origin to return to: Reference was reached some other way - a
//click on a row, or the Next key walking off the end of the script - and the key is being used to
//leave it. The script if the project has one and the first chapter if it has not, which either way
//is the document the project is. Asked of the documents rather than of the project's type, the way
//editorMode() and scriptLocator() decide everything else about a script.
function defaultJumpOrigin(){
  var loc = scriptLocator();

  if(!loc && chapterList.listOf(project, 'chapters').length > 0)
    loc = { list: 'chapters', index: 0 };

  return loc ? { locator: loc, caret: 0 } : null;
}

function moveChapUp(chapInd){
  if(editingScript()){
    moveCurrentScenes(-1);
    return;
  }

  var loc = chapterList.toLocator(project, chapInd);

  //The first Reference document of a screenplay project moving up: a block of scenes goes back
  //into the script, at its end, as a chapter would go back into Chapters. A prose document stays
  //where it is, since a screenplay's Chapters list has no room for prose.
  if(project.isScreenplay() && loc && loc.list == 'reference' && loc.index == 0){
    var chap = chapterList.resolve(project, loc);
    if(newChapter.isFountainChapter(chap)){
      chapterList.remove(project, loc);
      return detached(mergeIntoScript)(chap);
    }
    return;
  }

  var landed = chapterList.moveUp(project, loc);

  if(landed){
    project.hasUnsavedChanges = true;
    //Follow the chapter to wherever it ended up. Reordering inside a list shifts its combined
    //index by one; crossing the chapters/reference seam leaves it where it was.
    project.activeChapterIndex = chapterList.toCombinedIndex(project, landed);
  }

  updateFileList();
}

function moveChapDown(chapInd){
  if(editingScript()){
    //The last block moving down leaves the script for the top of Reference, the way the last
    //chapter of a novel does - a stashed scene, to be brought back the same way.
    if(!moveCurrentScenes(1))
      cutScenes('reference');
    return;
  }

  var landed = chapterList.moveDown(project, chapterList.toLocator(project, chapInd));

  if(landed){
    project.hasUnsavedChanges = true;
    project.activeChapterIndex = chapterList.toCombinedIndex(project, landed);
  }

  updateFileList();
}


function createNewProject(){
  const requestProjectTitle = require('./components/views/new-project_display');
  //Whichever kind is open is the likelier next one, so the dialog opens on it.
  var currentType = project.isScreenplay() ? 'screenplay' : 'novel';
  requestProjectTitle(detached(async function(title, type){
    if(title && title != ""){
      project = newProject();
      project.title = title;
      project.author = userSettings.defaultAuthor;
      project.initNotesChap();

      if(type === 'screenplay'){
        await addScreenplayScript(title);
        await displayProject();
        return;
      }

      await addNewChapter();
      await displayProject();
    }
  }), currentType);
}

//A screenplay project starts with its script: one chapter, named after the project, saved as
//.fountain (the `format` stamp is what tells chapter.js so before the file exists), and a title
//page carrying what the dialog and settings already know. Not addNewChapter(): that opens the
//rename box on the new row, and the script's name is the project's.
async function addScreenplayScript(title){
  const { setTitlePageValues } = require('./components/controllers/fountain');

  project.type = 'screenplay';
  project.titlePage = setTitlePageValues([], 'Title', [title]);
  if(project.author)
    project.titlePage = setTitlePageValues(project.titlePage, 'Author', [project.author]);

  var script = newChapter(project);
  script.format = 'fountain';
  script.title = title;
  script.hasUnsavedChanges = true;
  script.contents = getEmptyDelta();

  var landed = chapterList.append(project, 'chapters', script);
  project.hasUnsavedChanges = true;
  project.activeChapterIndex = chapterList.toCombinedIndex(project, landed);
}

async function addNewChapter(){
  var currentLoc = chapterList.activeLocator(project);
  var newChap = newChapter(project);
  newChap.hasUnsavedChanges = true;
  newChap.contents = getEmptyDelta();

  //A new chapter joins the Chapters list, right after the active one - except when a Reference
  //document is active, where it joins Reference instead. A Trash item active, or nothing in any
  //list yet, both fall through to appending onto the end of Chapters.
  //
  //A screenplay project's Chapters list is its script, and a script has no chapters: Ctrl+N with
  //the script active makes a Reference document instead - the character bible, the notes - which
  //is the only kind of document there is to add beside a script.
  var landed;
  if(currentLoc && currentLoc.list == 'reference')
    landed = chapterList.insertAt(project, 'reference', currentLoc.index + 1, newChap);
  else if(project.isScreenplay())
    landed = chapterList.append(project, 'reference', newChap);
  else if(currentLoc && currentLoc.list == 'chapters')
    landed = chapterList.insertAt(project, 'chapters', currentLoc.index + 1, newChap);
  else
    landed = chapterList.append(project, 'chapters', newChap);

  project.hasUnsavedChanges = true;
  //displayChapterByIndex() below renders the sidebar itself as its last step, so this used to
  //render it a second time for nothing.
  var thisIndex = chapterList.toCombinedIndex(project, landed);
  await displayChapterByIndex(thisIndex);
  editorQuill.enable();
  changeChapterTitle(thisIndex);
}

//Autosave must not do what an explicit save does on a read-only project: routing it to Save As
//would pop a file dialog over the reader every autosave interval while the Help doc is open.
//Nothing is lost by skipping - saveFile() would refuse the write anyway.
async function autosaveProject(){
  if(project.isReadOnly)
    return;
  await saveProject();
}

async function saveProject(onComplete){
  //A read-only project (the bundled Help doc) has nowhere of its own to be written back to, so an
  //explicit save becomes Save As - the reader's annotated copy gets a home they chose, and
  //saveAs() clears the flag once it lands there.
  if(project.isReadOnly)
    saveProjectAs(onComplete);
  else if(project.filename != ""){
    clearCurrentChapterIfUnchanged();
    if(await project.saveFile()){
      project.hasUnsavedChanges = false;
      updateFileList();
      if(onComplete)
        onComplete(true);
    }
    else if(onComplete)
      onComplete(false);
  }
  else
    saveProjectAs(onComplete);
}

//Not awaited by the caller: the dialog is what takes time, and it reports through onComplete,
//exactly as before. showFileDialog() itself is async now (listing its initial directory goes
//through the platform facade), so the call is `.catch()`-ed rather than awaited - see detached()'s
//own comment for why a dropped rejection here would otherwise vanish silently.
function saveProjectAs(onComplete) {
  const options = {
    title: 'Save project as...',
    defaultPath: sysDirectories.docs,
    filters: [
      { name: 'WareWoolf Projects', extensions: ['woolf'] }
    ],
    bookmarkedPaths: [sysDirectories.docs, sysDirectories.home],
    projectDirectory: project.directory,
    dialogType: 'save'
  };

  const showFileDialog = require('./components/views/file-dialog_display');
  showFileDialog(options, detached(async function(filepath){
    if (filepath){
      var savedPath = await project.saveAs(filepath);
      if(savedPath){
        userSettings.lastProject = savedPath;
        userSettings.save();
        project.hasUnsavedChanges = false;
        updateFileList();
        updateTitleBar();
        if(onComplete)
          onComplete(true);
        return;
      }
    }
    if(onComplete)
      onComplete(false);
  })).catch(reportDetachedFailure);
}

function saveProjectCopy() {
  const options = {
    title: 'Save a copy of project as...',
    defaultPath: sysDirectories.docs,
    filters: [
      { name: 'WareWoolf Projects', extensions: ['woolf'] }
    ],
    bookmarkedPaths: [sysDirectories.docs, sysDirectories.home],
    projectDirectory: project.directory,
    dialogType: 'save'
  };

  const showFileDialog = require('./components/views/file-dialog_display');
  showFileDialog(options, detached(async function(filepath){
    if (filepath){
      await project.saveAs(filepath, true);
    }

    updateFileList();
    updateTitleBar();
  })).catch(reportDetachedFailure);
}

function openAProject() {
  const options = {
    title: 'Open project...',
    defaultPath: sysDirectories.docs,
    filters: [
      { name: 'WareWoolf Projects', extensions: ['woolf'] }
    ],
    bookmarkedPaths: [sysDirectories.docs, sysDirectories.home],
    projectDirectory: project.directory,
    dialogType: 'open'
  };

  const showFileDialog = require('./components/views/file-dialog_display');
  showFileDialog(options, detached(async function(filepath){
    if (filepath)
      await openProjectAt(filepath[0]);
  })).catch(reportDetachedFailure);
}

//Shared by Open Project and Restore Backup, which differ only in how they come by the path.
async function openProjectAt(filepath){
  var missingChaps = await project.loadFile(filepath);
  if(await projectFailedToLoad(filepath))
    return;
  //Before displayProject() below, for the same reason setProject sets it before anything else:
  //a writer who browses to the bundled Help doc gets it read-only, exactly as Help > Open Help
  //Document already gives them.
  project.isReadOnly = isInsideInstallDirectory(filepath);
  if(missingChaps.length > 0){
    const promptForMissingPups = require('./components/views/missing-pups_display');
    await promptForMissingPups(project, function(resp){
      displayProject().catch(reportDetachedFailure);
    });
  }
  else{
    await displayProject();
  }
  userSettings.lastProject = filepath;
  userSettings.save();
}



function clearCurrentChapterIfUnchanged(){
  var ch = project.getActiveChapter();
  if(ch && (ch.hasUnsavedChanges == undefined || ch.hasUnsavedChanges == false)){
    ch.contents = null;
    ch.notes = null;
  }
};

//Structural vs cosmetic footnote changes apply on different schedules and with different sources -
//see docs/footnotes-plan.md's "Source discipline". A structural change (a marker's own deletion
//cascading to its body, a pasted marker's payload materializing into a real body) is a real edit
//and belongs in the same undo entry as whatever triggered it, so it runs synchronously here, with
//source 'user'. Cosmetic renumbering/reordering is not itself a thing a writer should be able to
//undo, so it is debounced and applied with source 'silent' below.
var applyingFootnoteStructuralChange = false;
var footnoteRenumberTimer = null;

editorQuill.on('text-change', function(delta, oldDelta, source) {
  if(source == "user"){
    if(!applyingFootnoteStructuralChange)
      applyFootnoteStructuralChanges();

    //Guarded the same way the notes handler below already is: getActiveChapter() is undefined once
    //every chapter has been permanently deleted, and there is nothing to attach this text to.
    var chap = project.getActiveChapter();
    if(chap){
      chap.contents = editorQuill.getContents();
      chap.hasUnsavedChanges = true;
      project.hasUnsavedChanges = true;
    }

    scheduleFootnoteRenumber();
    scheduleSceneListRefresh();

    //Not on the Scenes list's debounce: Tab and Shift+Tab reformat the line the caret is already
    //on, so no selection-change follows to pick the new type up, and a block that took a third of
    //a second to agree with what the writer just did would be the wrong answer for that long.
    refreshFormatBlock();
  }
});

//Applying this from inside the text-change handler re-enters it the moment updateContents() below
//fires its own text-change - applyingFootnoteStructuralChange is what stops that from recursing
//forever; the re-entrant call sees the now-clean content and finds nothing left to do regardless,
//but the flag makes that a guarantee rather than something resting on this pass happening to be
//idempotent.
function applyFootnoteStructuralChanges(){
  var Delta = Quill.import('delta');
  var current = editorQuill.getContents();

  //Checked here as well as inside applyStructuralFootnoteChanges, because the pass is only half
  //the per-keystroke cost: diffing its result against the whole document is the other half, and a
  //chapter with no footnotes in it pays that to be told nothing changed. Measured on a
  //90k-character chapter, the two together are about a millisecond of every keystroke on a desktop
  //- which is why this matters on the Pi the app is built for, where the same work costs several
  //times that. containsFootnotes walks the ops once and allocates nothing.
  if(!containsFootnotes(current))
    return;

  var structural = applyStructuralFootnoteChanges(current);
  var diff = new Delta(current).diff(new Delta(structural));

  if(diff.ops.length === 0)
    return;

  applyingFootnoteStructuralChange = true;
  try{
    editorQuill.updateContents(diff, 'user');
  }
  finally{
    applyingFootnoteStructuralChange = false;
  }

  //Numbered here and now rather than left to the debounce below. A structural change is the one
  //case where waiting is visible: it has just put a marker and a body on screen carrying whatever
  //id materializePayloads picked for them, and both render their number straight from that id, so
  //a second of debounce is a second of the writer watching the wrong number. Both updates land
  //inside the same text-change, so the browser paints once, with the right number already in it.
  //
  //Unguarded by the caret check runFootnoteRenumber makes, deliberately: that check protects a
  //writer mid-sentence in a note from an idle timer reordering the ground under them, which is not
  //what this is - the writer just made an edit, and the reorder is part of it.
  applyFootnoteRenumber();
}

function scheduleFootnoteRenumber(){
  if(footnoteRenumberTimer)
    clearTimeout(footnoteRenumberTimer);

  footnoteRenumberTimer = setTimeout(runFootnoteRenumber, 1000);
}

//With the caret inside a footnote body, the *reorder* is skipped so it never yanks the ground out
//from under someone mid-sentence in a note - deferred to save instead (see reconcile-footnotes.js's
//callers), which runs the full pass regardless of where the caret is. The numbering still applies:
//renumberFootnotesInPlace moves nothing, so there is no ground to yank, and holding it back was
//what left the second paragraph of a note printing a number of its own - it is a continuation, and
//this pass is what marks it as one - for as long as the writer stayed in the note.
function runFootnoteRenumber(){
  footnoteRenumberTimer = null;

  //getFormat() with no arguments force-focuses the editor to find a selection (see Quill's own
  //default parameter) - which is both pointless here (a debounced timer firing well after the
  //editor lost focus has no caret to protect) and, against a torn-down or never-focused editor,
  //throws rather than returning null. getSelection() alone never forces focus.
  var range = editorQuill.getSelection();
  if(range){
    var format = editorQuill.getFormat(range);
    if(format && format.footnoteBody != null){
      applyFootnoteRenumber(renumberFootnotesInPlace);
      return;
    }
  }

  applyFootnoteRenumber();
}

//Silent, so it is not itself undoable and does not re-enter the text-change handler above. Quill
//still hears about it through editor-change, which is what History listens on, so the undo stack
//is transformed rather than left pointing at indices this has moved.
function applyFootnoteRenumber(pass){
  var Delta = Quill.import('delta');
  var current = editorQuill.getContents();
  var renumbered = (pass || renumberFootnotes)(current);
  var diff = new Delta(current).diff(new Delta(renumbered));

  if(diff.ops.length > 0)
    editorQuill.updateContents(diff, 'silent');
}

editorQuill.on('selection-change', function(range, oldRange, source){
  if(range){
    project.textCursorPosition = range.index;
    followCaretInSceneList(range.index);
    refreshFormatBlock();
  }

  updateActiveFootnoteHighlight(range);
})

//Highlights the marker and body that belong to each other. Only #editor-container - the element
//Quill was constructed on, outside .ql-editor itself - is ever touched here; a dedicated <style>
//element is what actually paints the highlight, via a plain, non-dynamic selector rebuilt on every
//selection change, rather than mutating any node .ql-editor's own MutationObserver would see.
var footnoteHighlightStyle = null;

function updateActiveFootnoteHighlight(range){
  if(footnoteHighlightStyle == null){
    footnoteHighlightStyle = document.createElement('style');
    document.head.appendChild(footnoteHighlightStyle);
  }

  var id = null;
  if(range){
    var format = editorQuill.getFormat(range);
    id = (format && format.footnoteBody != null) ? String(format.footnoteBody) : markerAt(editorQuill, range.index);
  }

  var container = document.getElementById('editor-container');

  if(id == null){
    container.removeAttribute('data-active-footnote');
    footnoteHighlightStyle.textContent = '';
    return;
  }

  container.setAttribute('data-active-footnote', id);

  var escaped = id.replace(/"/g, '\\"');
  footnoteHighlightStyle.textContent =
    '#editor-container .ww-fnref[data-n="' + escaped + '"], ' +
    '#editor-container [data-footnote="' + escaped + '"] { background-color: rgba(255, 213, 79, 0.45); }';
}

notesQuill.on('text-change', function(delta, oldDelta, source){
  if(source == 'user'){
    if(userSettings.displayChapNotes){
      //getActiveChapter() is undefined once every chapter has been permanently deleted -
      //nothing to attach these notes to in that state.
      var chap = project.getActiveChapter();
      if(chap){
        chap.notes = notesQuill.getContents();
        chap.hasUnsavedChanges = true;
      }
    }
    else {
      project.notesChap.notes = notesQuill.getContents();
      project.notesChap.hasUnsavedChanges = true;
    }

    project.hasUnsavedChanges = true;
  }
});

async function moveToTrash(ind){
  var loc = chapterList.toLocator(project, ind);

  //Nothing at that index to trash - on an empty project this used to splice an empty list and
  //push the resulting undefined into the trash.
  if(loc == null)
    return;

  //Already in the trash, so the next step is permanent deletion rather than another move.
  if(loc.list == 'trash'){
    verifyToDelete(ind);
    return;
  }

  //A screenplay project's script never leaves its Chapters list: Delete Chapter on it takes the
  //block of scenes the selection covers out into Trash as a document of its own, and the script
  //stays. See docs/screenplay-plan.md, "One script".
  if(loc.list == 'chapters' && project.isScreenplay() && newChapter.isFountainChapter(chapterList.resolve(project, loc))){
    if(ind == project.activeChapterIndex)
      cutScenes('trash');
    return;
  }

  project.hasUnsavedChanges = true;
  var wasActive = ind == project.activeChapterIndex;

  //Remembered so restoreFromTrash() can put the chapter back where it came from - otherwise a
  //deleted reference chapter would come back as a regular chapter.
  var chap = chapterList.remove(project, loc);
  chap.trashedFrom = loc.list;
  chapterList.append(project, 'trash', chap);

  if(wasActive){
    //Select whatever slid into the trashed chapter's place, falling back down the lists as they
    //empty out.
    var next = chapterList.selectionAfterRemoval(project, loc);
    await displayChapterByIndex(next ? chapterList.toCombinedIndex(project, next) : 0);
  }
  else
    updateFileList();
}

async function deleteChapter(ind){
  var loc = chapterList.toLocator(project, ind);
  var deletedChap = chapterList.remove(project, loc);

  //Always save project file after deleting a chapter
  //so if user closes without saving it won't expect
  //the deleted chapter at next load...
  await deletedChap.deleteFile();

  if(ind == project.activeChapterIndex){
    //Same "stay on whatever slid into the gap, else fall back" rule moveToTrash() uses - this
    //used to check only project.chapters.length, which meant deleting the last trashed chapter
    //blanked the editor even when the project still had reference chapters to show.
    var next = chapterList.selectionAfterRemoval(project, loc);
    if(next)
      await displayChapterByIndex(chapterList.toCombinedIndex(project, next));
    else{
      editorQuill.disable();
      loadIntoEditor(editorQuill, getEmptyDelta());
    }
  }

  //But save it *after* reassigning the activeChapterIndex
  //in case it is the last chapter that was deleted.
  //And only if it is not a new project that has not yet been saved.
  if(project.directory != '')
    await project.saveFile();
  updateFileList();
  console.log("deleted " + ind);
}

function verifyToDelete(ind){
  var loc = chapterList.toLocator(project, ind);
  if(loc && loc.list == 'trash'){
    const displayDeleteConfirmation = require('./components/views/delete-confirmation_display');
    displayDeleteConfirmation(detached(async function(){
      await deleteChapter(ind);
      editorQuill.focus();
    }));
  }
}

async function restoreFromTrash(ind){
  var loc = chapterList.toLocator(project, ind);

  if(!loc || loc.list != 'trash')
    return;

  var wasActive = ind == project.activeChapterIndex;
  //Where the selection points has to be remembered as a locator rather than as the number it is
  //stored as: restoring appends to Chapters, which renumbers every reference and trash item after
  //it, so the number would go on naming a different document once the move is done.
  var activeLoc = wasActive ? null : chapterList.activeLocator(project);
  if(activeLoc && activeLoc.list == 'trash' && activeLoc.index > loc.index)
    activeLoc.index -= 1;

  project.hasUnsavedChanges = true;
  var chap = chapterList.remove(project, loc);
  //Reference chapters were only ever trashed by moveToTrash(), which stamped this - default to
  //chapters for anything trashed before that stamp existed.
  var destList = chap.trashedFrom == 'reference' ? 'reference' : 'chapters';
  delete chap.trashedFrom;

  //A screenplay project's Chapters list is its one script, so nothing is restored into it: a
  //block of scenes goes back into the script, at its end, and a prose document trashed from
  //Chapters (a novel's, before the project became what it is) lands in Reference instead.
  if(project.isScreenplay() && destList == 'chapters'){
    if(newChapter.isFountainChapter(chap)){
      await mergeIntoScript(chap);
      return;
    }
    destList = 'reference';
  }

  var landed = chapterList.append(project, destList, chap);

  if(wasActive){
    //Follow the restored chapter to its new place. Leaving activeChapterIndex where it was left
    //the editor still showing this chapter while the index named whatever slid into its old slot -
    //so the next keystroke was written into that other chapter, and saved over its file.
    await displayChapterByIndex(chapterList.toCombinedIndex(project, landed));
  }
  else{
    if(activeLoc)
      project.activeChapterIndex = chapterList.toCombinedIndex(project, activeLoc);
    updateFileList();
  }
}

function changeChapterTitle(ind){
  //In a script with headings the sidebar's rows are scenes, and renaming one edits the heading
  //line itself. A script with no headings yet shows its own chapter row, renamed like any other,
  //and so does a trashed script, whose row is its own rather than the Scenes list's.
  if(editingScript() && currentScenes().length > 0){
    changeSceneTitle(sceneAt(currentScenes(), project.textCursorPosition || 0));
    return;
  }

  //Only a rename that follows a click has anything to wait for - see selectChapterFromList() above.
  //A rename from the keyboard, or the one that opens on a chapter just added or split off, still
  //runs straight through and puts its box in the row before returning.
  if(pendingListSelections > 0){
    listSelectionsSettled.then(function(){
      openRenameBox(ind);
    }).catch(reportDetachedFailure);
    return;
  }

  openRenameBox(ind);
}

function openRenameBox(ind){
  var chap = chapterList.chapterAt(project, ind);
  if(!chap)
    return;

  renameChapterInList(ind, {
    onCommit: function(newTitle){
      chap.title = newTitle;
      project.hasUnsavedChanges = true;
      chap.hasUnsavedChanges = true;
      updateFileList();
      editorQuill.focus();
    },
    onCancel: function(){
      updateFileList();
      editorQuill.focus();
    },
    onDismiss: function(){
      updateFileList();
    }
  });
}

//A footnote's marker and its body must land on the same side of the split, wherever the marker
//went - see reconcile-footnotes.js's redistributeFootnotes. Refused outright when the caret sits
//inside a footnote body: any snapping rule would either produce an empty chapter or silently move
//the split point the writer actually chose, and neither is better than asking them to move the
//caret out of the note first.
async function splitChapter(){
  var selection = editorQuill.getSelection(true);
  if(!selection)
    return;

  var format = editorQuill.getFormat(selection);
  if(format && format.footnoteBody != null){
    const showBlockedActionAlert = require('./components/views/blocked-action_display');
    showBlockedActionAlert('Cannot split a chapter inside a footnote. Move the caret out of the note first.');
    return;
  }

  var current = editorQuill.getContents();
  var fragments = redistributeFootnotes(splitDeltaAtIndices(current, [selection.index]));

  var Delta = Quill.import('delta');
  var reconciledFirst = new Delta(fragments[0]);
  editorQuill.updateContents(new Delta(current).diff(reconciledFirst), 'user');

  await addImportedChapter(fragments[1], "untitled");
  changeChapterTitle(project.activeChapterIndex);
}

function increaseEditorWidthSetting(){
  userSettings.editorWidth++;
  updateEditorWidth();
  userSettings.save();
}

function descreaseEditorWidthSetting(){
  userSettings.editorWidth--;
  updateEditorWidth();
  userSettings.save();
}

function increaseFontSizeSetting(){
  userSettings.fontSize++;
  updateFontSize();
  userSettings.save();
  scrollChapterListToActiveChapter();
}

function decreaseFontSizeSetting(){
  userSettings.fontSize--;
  updateFontSize();
  userSettings.save();
  scrollChapterListToActiveChapter();
}

function scrollChapterListToActiveChapter(){
  //No chapter/reference/trash item is marked active on a project with nothing in any of the
  //three lists.
  var activeChapter = document.querySelector('.activeChapter');
  if(!activeChapter)
    return;

  scrollIntoViewIfNeeded(document.getElementById('chapter-list-sidebar'), activeChapter);
}

// ------------------------------------------------------------------------------------------
// Scenes - docs/screenplay-plan.md, "The Scenes sidebar"
// ------------------------------------------------------------------------------------------

//The scenes of the script in the editor, as of the last sidebar render or refresh. Cached so the
//caret's every move (followCaretInSceneList) does not walk the document; a user text-change
//refreshes it, debounced, and re-renders the rows only when the headings themselves changed.
var cachedScenes = [];
var cachedSceneTitles = null;
var activeSceneRow = -1;
var sceneListRefreshTimer = null;

function currentScenes(){
  return sceneIndex(editorQuill.getContents());
}

//The project's script: the .fountain chapter the Scenes rows are read from, whichever document is
//in the editor. Found the same way editorMode() decides what the editor is showing - by asking the
//document what it is rather than by a flag - so nothing has to be told when a project changes.
function scriptLocator(){
  var chapters = chapterList.listOf(project, 'chapters');

  for(var i = 0; i < chapters.length; i++){
    if(newChapter.isFountainChapter(chapters[i]))
      return { list: 'chapters', index: i };
  }

  return null;
}

function scriptChapter(){
  var loc = scriptLocator();
  return loc ? chapterList.resolve(project, loc) : null;
}

//The script's scenes as of the last time they could be read, for the stretches when the script is
//not the document in the editor: its contents are dropped the moment it is left unedited
//(clearCurrentChapterIfUnchanged), and the sidebar still has to list its scenes. Keyed by the
//chapter object, so a different project's script is never answered for with this one's.
var scriptScenes = null;
var scriptScenesFor = null;
var loadingScriptScenes = false;

function rememberScriptScenes(script, scenes){
  scriptScenesFor = script;
  scriptScenes = scenes;
}

//What renderChapterList is handed for its top section: null for a novel, otherwise the script's
//scenes, the one the caret is in (none, while the caret is in another document) and whether the
//script has unsaved changes - the header carries that marker, since no one scene row could.
//
//The rows come from the script whether or not it is the document being edited: a writer who steps
//into a Reference document or the trash is still working on the same screenplay, and the scene
//list is how a screenplay is navigated. Clicking one goes back to the script and lands on it.
function sceneListForSidebar(){
  var script = scriptChapter();

  if(!script){
    cachedScenes = [];
    cachedSceneTitles = null;
    activeSceneRow = -1;
    scriptScenes = null;
    scriptScenesFor = null;
    return null;
  }

  if(editingScript()){
    cachedScenes = currentScenes();
    cachedSceneTitles = cachedScenes.map(function(scene){ return scene.title; });
    activeSceneRow = sceneAt(cachedScenes, project.textCursorPosition || 0);
    rememberScriptScenes(script, cachedScenes);

    return { rows: cachedScenes, active: activeSceneRow, unsaved: Boolean(script.hasUnsavedChanges) };
  }

  //Another document is in the editor, so there is no caret in the script and no cached list for
  //followCaretInSceneList to move a highlight around in.
  cachedScenes = [];
  cachedSceneTitles = null;
  activeSceneRow = -1;

  return { rows: scriptScenesNow(script), active: -1, unsaved: Boolean(script.hasUnsavedChanges) };
}

//The script's scenes without the editor: from its contents if it still holds them (an unsaved
//script keeps them wherever the caret goes), otherwise from the last list read off it, otherwise
//from its file - which is a read, so the rows it produces arrive in a later render.
function scriptScenesNow(script){
  if(script.contents != null)
    return sceneIndex(script.contents);

  if(scriptScenesFor === script)
    return scriptScenes;

  loadScriptScenes(script);
  return [];
}

//A project opened onto a Reference document has never had its script in the editor, so the only
//place its scene headings are is the file. Read once and remembered; a failure remembers an empty
//list rather than nothing, so the render it triggers does not ask for the file again, and again.
//An unsaved script with no file yet has nothing to read and no scenes to show.
function loadScriptScenes(script){
  if(loadingScriptScenes || !script.filename)
    return;

  loadingScriptScenes = true;

  //keepProjectTitlePage, because this is a read for the sidebar's benefit and not a load of the
  //document: the title page the writer has in Properties is not the file's to replace here.
  Promise.resolve().then(function(){
    return script.getFile({ keepProjectTitlePage: true });
  }).then(function(contents){
    rememberScriptScenes(script, sceneIndex(contents));
  }).catch(function(err){
    rememberScriptScenes(script, []);
    reportDetachedFailure(err);
  }).then(function(){
    loadingScriptScenes = false;

    if(scriptChapter() === script && !editingScript())
      updateFileList();
  });
}

function scheduleSceneListRefresh(){
  if(editorMode() !== 'screenplay')
    return;

  if(sceneListRefreshTimer)
    clearTimeout(sceneListRefreshTimer);

  sceneListRefreshTimer = setTimeout(refreshSceneListIfChanged, 300);
}

//The indices are re-read on every refresh, since typing above a heading moves it; the rows are
//rebuilt only when a heading's text changed, one appeared or went, or the unsaved marker on the
//header has to change - which a keystroke does once, the first after a save.
function refreshSceneListIfChanged(){
  sceneListRefreshTimer = null;
  //A debounce that outlives its editor - a test's render torn down under a pending timer - must
  //not render into whatever sidebar is on the page now. The editor being on the page is the
  //condition for any of this having somewhere to draw.
  if(editorMode() !== 'screenplay' || !document.body.contains(editorQuill.root))
    return;

  refreshPageMarks();

  //The page marks are the editor's, and a trashed script in it gets them like any other script.
  //The rows are the project's script's, and typing in a document beside it cannot change them.
  if(!editingScript())
    return;

  var scenes = currentScenes();
  var titles = scenes.map(function(scene){ return scene.title; });
  var sameTitles = cachedSceneTitles != null && titles.length === cachedSceneTitles.length &&
    titles.every(function(title, i){ return title === cachedSceneTitles[i]; });

  var chap = project.getActiveChapter();
  var headerMarked = document.getElementById('chapters-header').textContent.slice(-1) === '*';
  var markerRight = headerMarked === Boolean(chap && chap.hasUnsavedChanges);

  if(sameTitles && markerRight){
    cachedScenes = scenes;
    followCaretInSceneList(project.textCursorPosition || 0);
    return;
  }

  updateFileList();
}

//Moves the highlight with the caret: a class toggle on two rows, never a rebuild.
function followCaretInSceneList(index){
  if(editorMode() !== 'screenplay' || cachedScenes.length === 0)
    return;

  var k = sceneAt(cachedScenes, index);
  if(k === activeSceneRow)
    return;

  activeSceneRow = k;
  markActiveSceneRow(k);
}

//A click on a scene row. From another document the row is a way back into the script, so the
//script is displayed first and the caret lands on the scene that was clicked - the same journey
//clicking a chapter row makes, ending somewhere inside the document rather than at its top. Routed
//through the pending-selection chain for the same reason a chapter click is: a double-click on the
//row means a rename, and the load must be over before its box goes in.
function selectScene(k){
  if(!editingScript()){
    var loc = scriptLocator();
    if(!loc)
      return;

    return trackListSelection(displayChapterByIndex(chapterList.toCombinedIndex(project, loc)).then(function(){
      jumpToSceneNumber(k);
    }));
  }

  jumpToSceneNumber(k);
}

function jumpToSceneNumber(k){
  var scenes = currentScenes();
  if(!scenes[k])
    return;

  jumpToScene(scenes[k].index);
}

function jumpToScene(start){
  if(start == null)
    return;

  editorQuill.setSelection(start, 0, 'user');
  project.textCursorPosition = start;
}

//The editor's selection, for the keys that act on the block of scenes it covers. Asked of Quill
//first; with the focus elsewhere (the sidebar, the notes) it has none, and the caret's last known
//place stands in for it.
function editorSelection(){
  return editorQuill.getSelection() || { index: project.textCursorPosition || 0, length: 0 };
}

//The block of scenes the selection covers: the caret's scene, or every scene a range touches.
function selectedSceneBlock(){
  return sceneBlock(currentScenes(), editorSelection());
}

//The block of scenes the selection covers swaps places with the scene above or below it, as one
//user change - one undo entry. A range selection covers the block again afterwards, so holding the
//key walks the block; a caret follows the block's first heading. Answers whether there was a
//neighbour to swap with. See moveScenes for what a block is.
function moveCurrentScenes(direction){
  var Delta = Quill.import('delta');
  var current = editorQuill.getContents();
  var range = editorSelection();
  var block = sceneBlock(sceneIndex(current), range);
  var moved = block ? moveScenes(current, block.from, block.to, direction) : null;

  if(!moved)
    return false;

  editorQuill.updateContents(new Delta(current).diff(new Delta(moved.ops)), 'user');

  if(range.length > 0){
    //One short of the block's length: its last character is the newline before the next heading,
    //and a selection ending there would read as reaching into that scene.
    editorQuill.setSelection(moved.start, moved.length - 1, 'user');
    project.textCursorPosition = moved.start;
  }
  else
    jumpToScene(moved.start);

  updateFileList();
  return true;
}

//Takes the block of scenes the selection covers out of the script and makes a .fountain document
//of it, titled by its first heading: appended to Trash, stamped as trashed from Chapters so
//Restore knows to merge it back, or put at the top of Reference. The script stays in the editor
//with the caret where the block was. Answers where the block landed, or null when the selection
//covered no scene. See docs/screenplay-plan.md, "One script".
//
//The cut is applied with source 'api', which the editor's history does not record: an undo entry
//that put the text back would leave the block in Trash as well. Restore is the undo. And because
//the text-change handler only records a user change on the chapter, the cut records itself.
function cutScenes(destList){
  var block = selectedSceneBlock();
  var split = block ? splitScenes(editorQuill.getContents(), block.from, block.to) : null;

  if(!split)
    return null;

  var title = currentScenes()[block.from].title;
  editorQuill.deleteText(split.start, split.length, 'api');
  recordEditorContents();

  var fragment = newChapter(project);
  fragment.format = 'fountain';
  fragment.title = title || 'Scene';
  fragment.contents = split.extracted;
  fragment.hasUnsavedChanges = true;

  var landed;
  if(destList == 'trash'){
    fragment.trashedFrom = 'chapters';
    landed = chapterList.append(project, 'trash', fragment);
  }
  else
    landed = chapterList.insertAt(project, 'reference', 0, fragment);

  //Neither landing place is before the script in the combined order, so the script's own index,
  //and the editor showing it, are as they were.
  project.hasUnsavedChanges = true;
  jumpToScene(Math.min(split.start, editorQuill.getLength() - 1));
  refreshPageMarks();
  updateFileList();
  return landed;
}

//What the text-change handler does for a user change, for a change made with another source.
function recordEditorContents(){
  var chap = project.getActiveChapter();
  if(chap){
    chap.contents = editorQuill.getContents();
    chap.hasUnsavedChanges = true;
    project.hasUnsavedChanges = true;
  }
}

//Puts a .fountain document's scenes back into the script, at its end, and shows the script with
//the caret on the first of them - from where the reorder keys carry the block up to where it
//belongs. `chap` has already been taken out of its list. Its file goes once the script holds its
//scenes: the script is saved first, when the project has a directory, so there is no moment in
//which the scenes are in neither file, and the project file follows so the next load does not
//expect a document whose file is gone - as deleteChapter() does for the same reason.
//
//Read from deltas, never file text: a fragment's file carries the project's title page at its head
//on every save, and that page is not the fragment's to restore (keepProjectTitlePage).
//
//A project with no script - every scene of it cut away and the file gone, then a block restored -
//gets the block as its script. See docs/screenplay-plan.md, "One script".
async function mergeIntoScript(chap){
  var loc = scriptLocator();

  if(!loc){
    project.hasUnsavedChanges = true;
    var placed = chapterList.append(project, 'chapters', chap);
    await displayChapterByIndex(chapterList.toCombinedIndex(project, placed));
    return;
  }

  var script = chapterList.resolve(project, loc);
  var extra = chap.contents != null ? chap.contents : await chap.getFile({ keepProjectTitlePage: true });
  var base = script.contents != null ? script.contents : await script.getFile({ keepProjectTitlePage: true });
  var merged = appendScenes(base || getEmptyDelta(), extra || getEmptyDelta());

  script.contents = { ops: merged.ops };
  script.hasUnsavedChanges = true;
  project.hasUnsavedChanges = true;

  if(project.directory != ''){
    await script.saveFile();
    await chap.deleteFile();
    await project.saveFile();
  }
  else
    await chap.deleteFile();

  //The script is what to show, and clearCurrentChapterIfUnchanged() on the way in must look at it
  //(unsaved, so kept) rather than at whatever the removed document's index now names.
  var scriptIndex = chapterList.toCombinedIndex(project, loc);
  project.activeChapterIndex = scriptIndex;
  await displayChapterByIndex(scriptIndex);
  jumpToScene(merged.start);
  updateFileList();
}

//What Tools > Characters/Locations reads and writes: the script, whether or not it is the document
//in the editor. The dialog asks for the delta again after every change it makes, so this has to be
//the live copy each time - the editor's while the script is being edited, and the chapter's
//contents when the caret is off in a Reference note.
//
//The one asynchronous part is getting those contents in the first place, for a project opened onto
//another document (clearCurrentChapterIfUnchanged leaves the script holding none), so it is done
//once here before the dialog opens and everything the dialog then does is synchronous. Read with
//keepProjectTitlePage, as every read of a script that is not a load must be: the file carries the
//project's title page at its head, and Properties may hold a newer one.
async function screenplayNamesView(){
  var script = scriptChapter();

  if(script && !editingScript() && script.contents == null && script.filename)
    script.contents = await script.getFile({ keepProjectTitlePage: true });

  return {
    getDelta: function(){
      if(editingScript())
        return editorQuill.getContents();

      return script ? script.contents : null;
    },
    rename: function(type, from, to){
      return renameInScript(script, type, from, to);
    }
  };
}

//Every use of a character's name, or every heading in a location, renamed at once - the lines
//screenplay-editor.js's renameName rewrites. Answers how many of them there were.
//
//Applied as a 'user' change when the script is in the editor, so it is one entry in the editor's
//history and Ctrl+Z puts the old name back the way it does for any other edit. With the script out
//of the editor there is no history to put it in, so its contents are replaced and it is marked
//unsaved, as a scene merged back into it is.
function renameInScript(script, type, from, to){
  if(!script)
    return 0;

  var current = editingScript() ? editorQuill.getContents() : script.contents;
  var renamed = current ? renameName(current, type, from, to) : null;
  if(!renamed)
    return 0;

  if(editingScript()){
    var Delta = Quill.import('delta');
    editorQuill.updateContents(new Delta(current).diff(new Delta(renamed.ops)), 'user');
  }
  else{
    script.contents = { ops: renamed.ops };
    script.hasUnsavedChanges = true;
    project.hasUnsavedChanges = true;
  }

  //A renamed location is a renamed scene row, so the sidebar has to be rebuilt either way: the
  //editor's own debounce would get there for a script being edited, but a third of a second after
  //a dialog the writer is still looking at.
  refreshPageMarks();
  updateFileList();
  return renamed.count;
}

//A double-click on a scene row from another document is two clicks first, so the script is already
//on its way into the editor by the time the rename is asked for, and the box goes into the row that
//load leaves behind. Waiting for it is what selectChapterFromList()'s chain is for.
function changeSceneTitle(k){
  if(pendingListSelections > 0){
    listSelectionsSettled.then(function(){
      openSceneRenameBox(k);
    }).catch(reportDetachedFailure);
    return;
  }

  openSceneRenameBox(k);
}

//Renaming a scene row edits the heading line itself, in place and as a user change, so it is
//undoable and the sidebar follows through the ordinary refresh. Capitals, as a heading gets when
//it is typed into being.
function openSceneRenameBox(k){
  var scenes = currentScenes();
  if(k < 0 || k >= scenes.length)
    return;

  renameSceneInList(k, {
    onCommit: function(newTitle){
      replaceSceneHeading(k, newTitle);
      updateFileList();
      editorQuill.focus();
    },
    onCancel: function(){
      updateFileList();
      editorQuill.focus();
    },
    onDismiss: function(){
      updateFileList();
    }
  });
}

//The script in the editor's page estimate, for Word Count - see fountain.js's estimatePages.
function scriptPageEstimate(){
  const { estimatePages, deltaToElements } = require('./components/controllers/fountain');
  return estimatePages(deltaToElements(editorQuill.getContents()));
}

function replaceSceneHeading(k, title){
  var Delta = Quill.import('delta');
  var scene = currentScenes()[k];
  if(!scene)
    return;

  editorQuill.updateContents(new Delta().retain(scene.index).delete(scene.title.length).insert(title.toUpperCase()), 'user');
}

//The Help doc is reference material, not the reader's own work: it has to describe the version
//actually installed. Copying it to userData on first open (as the Frankenstein example does, since
//that one is a starter project meant to be edited) meant the copy was made once and reused
//forever, so a release that updated the Help doc would never be seen by anyone who had already
//launched the app. Open the bundled copy in place instead, and mark the project read-only so the
//save paths know it cannot be written to. Anyone who wants to annotate it gets a Save As.
//Deliberately not setProject(path, true), even though that now takes the flag. setProject() runs
//convertLegacyProject() and the missing-chapters repair screen, and neither belongs to a document
//the reader cannot edit: repairing it would mean rewriting a file in the install directory, and
//there is nothing to repair anyway, since the Help doc ships complete.
async function openHelpDoc(){
  const bundledHelpDoc = sysDirectories.app + "/examples/HelpDoc/HelpDoc.woolf";

  await project.loadFile(bundledHelpDoc);
  if(await projectFailedToLoad(bundledHelpDoc))
    return;
  project.isReadOnly = true;
  await displayProject();
}

function exitApp(){
  backupThenFinish(confirmExit, 'Exit Without Backup');
}

//File > Reboot, Linux only (see index.js). It takes the same route out as Exit rather than a
//shorter one, and that is the whole point of it existing in the menu at all: unsaved work is
//prompted for first (proceedOrConfirmSave, below), the auto-backup still has to finish before the
//machine goes down, and only then does anything reach systemctl. A reboot from a terminal - the
//only other way to get one on a writerDeck that boots straight into WareWoolf - skips all three.
function rebootMachine(){
  backupThenFinish(rebootSystem, 'Reboot Without Backup');
}

//File > Shut Down, Linux only, and the same route out as Reboot for the same reasons.
function shutdownMachine(){
  backupThenFinish(shutdownSystem, 'Shut Down Without Backup');
}

//Exit and Reboot differ only in what ends the session, so the part before that is shared: run the
//auto-backup if one is configured and the project has somewhere to be backed up to, report its
//progress, and hand over once it is done. `finish` is also what the alert's skip button calls, so
//a backup that stalls does not strand a writer who wanted the machine off.
function backupThenFinish(finish, skipLabel){
  if(userSettings.autoBackup == true && project.filename != ''){
    alertBackupResult('Loading backup tools...', finish, skipLabel);
    const { backupProject, BACKUP_FINISHED } = require('./components/controllers/backup-project');
    backupProject(project, userSettings, sysDirectories.docs, function(update){
      alertBackupResult(update, finish, skipLabel);
      if(update == BACKUP_FINISHED)
        finish();
    });
  } else {
      finish();
  }
}

function confirmExit(){
  platform.confirmExit().catch(function(err){
    require('./components/controllers/error-log').logError(err);
  });
}

//Nothing follows a successful call: the machine is on its way down. A rejection is the case worth
//handling - no systemctl, or polkit refusing the session - and it is reported rather than only
//logged, since the writer asked for a reboot and would otherwise be left watching a menu item that
//did nothing at all.
function rebootSystem(){
  platform.rebootSystem().catch(function(err){
    require('./components/controllers/error-log').logError(err);
    const showBlockedActionAlert = require('./components/views/blocked-action_display');
    showBlockedActionAlert('Could not reboot: ' + err.message);
  });
}

//As rebootSystem: a refusal is shown, not only logged.
function shutdownSystem(){
  platform.shutdownSystem().catch(function(err){
    require('./components/controllers/error-log').logError(err);
    const showBlockedActionAlert = require('./components/views/blocked-action_display');
    showBlockedActionAlert('Could not shut down: ' + err.message);
  });
}

//Adapts backup-project.js's stream of progress messages onto the alert popup: every message is
//shown, and the one that means the run is over takes the popup down with it.
//
//`skipBackup` used to be a boolean meaning "and offer a button that quits anyway", with confirmExit
//wired in here. It is the function itself now, because Reboot needs the same button to do something
//else - a backup started from the menu still passes nothing and still gets no button at all
//(backupProject calls this with the message alone), which is the case the flag existed to draw.
function alertBackupResult(msg, skipBackup = null, skipLabel){
  const { showBackupAlert, hideBackupAlert } = require('./components/views/working_display');
  const { BACKUP_FINISHED } = require('./components/controllers/backup-project');

  if(msg == BACKUP_FINISHED){
    hideBackupAlert();
    return;
  }

  showBackupAlert(msg, skipBackup, skipLabel);
}

//Makes `chap` a screenplay project's script - its one script. Whatever scripts its Chapters list
//held go to Trash first, stamped as trashed from there, so nothing is lost and Restore can bring
//one back, merged into the new script as a block of scenes (mergeIntoScript). Answers where the
//new script landed. A screenplay project is one script and any number of Reference documents; this
//is the one way a script enters the Chapters list other than New Project, and what keeps it to one.
function installScript(chap){
  var chapters = chapterList.listOf(project, 'chapters');

  for(var i = chapters.length - 1; i >= 0; i--){
    if(newChapter.isFountainChapter(chapters[i])){
      var old = chapterList.remove(project, { list: 'chapters', index: i });
      old.trashedFrom = 'chapters';
      chapterList.append(project, 'trash', old);
    }
  }

  project.hasUnsavedChanges = true;
  return chapterList.append(project, 'chapters', chap);
}

//`format` is 'fountain' for an imported screenplay (import.js's importScreenplay), which is what
//has it saved as a .fountain file and shown in screenplay mode; absent for everything else.
//`extras` is import.js's whole packaged chapter. Only a Scrivener import fills in the parts read
//here: the synopsis as `summary`, the document notes as `notes` (a delta, saved beside the chapter
//like any notes), and `list: 'reference'` for a document from outside the Manuscript.
async function addImportedChapter(chapDelta, title, format, extras){
  var newChap = newChapter(project);
  newChap.hasUnsavedChanges = true;
  newChap.contents = chapDelta;
  newChap.title = title;
  if(format === 'fountain')
    newChap.format = 'fountain';
  if(extras && extras.summary)
    newChap.summary = extras.summary;
  if(extras && extras.notes)
    newChap.notes = extras.notes;

  //Same placement rule as addNewChapter(): joins Reference after the active document if that's
  //what's active, otherwise appends onto Chapters (which also covers a Trash item being active -
  //project.activeChapterIndex + 1 used to be passed straight to displayChapterByIndex() below,
  //which only happened to land correctly because a Chapter or Reference document being active
  //keeps that arithmetic in sync with the insert position; a Trash item active does not).
  //
  //A screenplay project holds one script, so a script imported into one takes the script's place
  //(installScript), whatever document is showing. And, as in addNewChapter(), a prose document
  //imported into one goes to Reference: the project's Chapters list is its script, and the Scenes
  //sidebar shows that script's headings rather than chapter rows, so a chapter put beside the
  //script would have no row at all.
  var currentLoc = chapterList.activeLocator(project);
  var landed;
  //A Scrivener project's Research comes in after its Manuscript, so by the time the first Reference
  //document arrives the active document is the last imported chapter - appended rather than placed
  //after it, the rest follow it in binder order by the rule below.
  if(project.isScreenplay() && format === 'fountain')
    landed = installScript(newChap);
  else if(extras && extras.list === 'reference' && !(currentLoc && currentLoc.list == 'reference'))
    landed = chapterList.append(project, 'reference', newChap);
  else if(currentLoc && currentLoc.list == 'reference')
    landed = chapterList.insertAt(project, 'reference', currentLoc.index + 1, newChap);
  else if(project.isScreenplay())
    landed = chapterList.append(project, 'reference', newChap);
  else
    landed = chapterList.insertAt(project, 'chapters', currentLoc && currentLoc.list == 'chapters' ? currentLoc.index + 1 : project.chapters.length, newChap);

  //displayChapterByIndex() below renders the sidebar itself as its last step, so this used to
  //render it a second time for nothing.
  await displayChapterByIndex(chapterList.toCombinedIndex(project, landed));
}

async function toggleChapterNotes(){
  userSettings.displayChapNotes = !userSettings.displayChapNotes;
  userSettings.save();
  await refreshNotesDisplay();
}


function editorHasFocus(){
  return editorIsVisible() && document.querySelector(".ql-editor") === document.activeElement;
}

function editorIsVisible(){
  return document.getElementById('writing-field').classList.contains('visible');
}

//Both channels below show the same "you have unsaved changes - save first?" prompt before doing
//something that would otherwise discard them; only exit-app-clicked refreshes the sidebar's
//unsaved-change markers first (open-clicked never has, though there's no obvious reason it
//shouldn't - preserved here rather than unified, since it's a real behaviour difference, not a
//mechanical one).
function proceedOrConfirmSave(continueFunc, refreshFileListFirst){
  if(project.hasUnsavedChanges){
    const displayExitConfirmation = require('./components/views/exit-confirmation_display');
    if(refreshFileListFirst)
      updateFileList();
    displayExitConfirmation(detached(saveProject), continueFunc);
  }
  else
    continueFunc();
}

//File > Import, and Wi-Fi Transfer's Import button, which hands over `preset` - the inbox file the
//writer chose, and the file type its extension suggests (see import_display.js).
function showImportDialog(preset){
  const showImportOptions = require('./components/views/import_display');
  //The finish callback carries the imported book's own title and author when the format had any -
  //only an epub does. applyBookMetadata (import.js) decides what to do with it.
  const { applyBookMetadata } = require('./components/controllers/import');
  showImportOptions(sysDirectories, detached(addImportedChapter), detached(async function(bookMetadata, importReports){
    applyBookMetadata(project, bookMetadata);
    //An imported script takes the place of a screenplay project's script (installScript), and
    //its title page comes with it: the project's title page, title and author become the
    //imported script's, the way a .fountain's own title page wins on load. A script with no
    //title page of its own leaves the project's alone.
    if(bookMetadata && Array.isArray(bookMetadata.titlePage) && bookMetadata.titlePage.length > 0 &&
        project.isScreenplay()){
      newChapter.adoptTitlePage(project, bookMetadata.titlePage);
      project.hasUnsavedChanges = true;
    }
    await displayChapterByIndex(project.activeChapterIndex);
    if(project.chapters.length > 0)
      editorQuill.enable();
    //Last, so it is what has focus: what the import left out, for a format that says.
    require('./components/views/import-report_display')(importReports);
  }), project, preset);
}

//Most menu/IPC commands share one shape: lazily require a view module and call it with some
//subset of (project, userSettings, sysDirectories, ...), sometimes only while the editor has
//focus. Collecting them here means the focus guard - previously an ad-hoc `if(editorHasFocus())`
//repeated at some call sites and not others, with no way to see the whole set at a glance - is now
//one flag per entry, visible in one place. It does NOT change which channels currently have it:
//convert-tabs/renumber-chapters/tab-indent-paragraphs/center-all-heads all edit chapter content
//without requiring editor focus, exactly as before, even though convert-first-lines and
//convert-italics (equally project-wide) do require it - a real inconsistency, left exactly as it
//was rather than resolved here, since which behaviour is correct is a product decision.
//
//A channel stays outside this table when it does not fit the shape above: open-clicked and
//exit-app-clicked are folded in via proceedOrConfirmSave() since their control flow reduces to
//that one pattern, but file-opened-from-outside-warewoolf takes its own argument (the opened
//path) and has a distinct multi-branch shape, so it is registered separately below the table.
const menuCommands = {
  'save-clicked': { run: function(){ return saveProject(); } },
  'save-as-clicked': { run: function(){ saveProjectAs(); } },
  'open-clicked': { run: function(){ proceedOrConfirmSave(openAProject); } },
  'new-project-clicked': { run: function(){ createNewProject(); } },
  'import-clicked': { run: function(){
    showImportDialog();
  } },
  'export-clicked': { run: function(){
    const showExportOptions = require('./components/views/export_display');
    showExportOptions(project, userSettings, sysDirectories);
  } },
  'properties-clicked': { run: function(){
    const showProperties = require('./components/views/properties_display');
    showProperties(project, userSettings);
  } },
  'compile-clicked': { run: function(){
    const showCompileOptions = require('./components/views/compile_display');
    showCompileOptions(project, sysDirectories, userSettings);
  } },
  'word-count-clicked': { run: function(){
    const showWordCount = require('./components/views/wordcount_display');
    return showWordCount(project, editorQuill, userSettings, editorMode() === 'screenplay' ? scriptPageSession() : null);
  } },
  'find-replace-clicked': { requiresFocus: true, run: function(){
    const showFindReplace = require('./components/views/findreplace_display');
    showFindReplace(project, editorQuill, detached(displayChapterByIndex));
  } },
  'spellcheck-clicked': { requiresFocus: true, run: function(){
    const showSpellcheck = require('./components/views/spellcheck_display');
    const { getBeginningOfCurrentWord } = require('./components/controllers/spellcheck');
    const { getIndexableText } = require('./components/controllers/quill-utils');
    var currentIndex = editorQuill.getSelection(true).index;
    var beginningOfWord = getBeginningOfCurrentWord(getIndexableText(editorQuill), currentIndex);
    return showSpellcheck(editorQuill, project, detached(displayChapterByIndex), beginningOfWord);
  } },
  'convert-first-lines-clicked': { requiresFocus: true, run: function(){
    const showConvertFirstLines = require('./components/views/convert-first-lines_display');
    showConvertFirstLines(project, detached(function(){
      return displayChapterByIndex(project.activeChapterIndex);
    }));
  } },
  'headings-to-chaps-clicked': { requiresFocus: true, run: function(){
    const showBreakHeadingsOptions = require('./components/views/headings-to-chapters_display');
    showBreakHeadingsOptions(editorQuill, detached(addImportedChapter));
  } },
  'convert-italics-clicked': { requiresFocus: true, run: function(){
    const showItalicsOptions = require('./components/views/convert-italics_display');
    showItalicsOptions(project, detached(function(){
      return displayChapterByIndex(project.activeChapterIndex);
    }));
  } },
  'split-chapter-clicked': { requiresFocus: true, run: function(){ return splitChapter(); } },
  'add-chapter-clicked': { requiresFocus: true, run: function(){ return addNewChapter(); } },
  'delete-chapter-clicked': { requiresFocus: true, run: function(){ return moveToTrash(project.activeChapterIndex); } },
  'restore-chapter-clicked': { requiresFocus: true, run: function(){ return restoreFromTrash(project.activeChapterIndex); } },
  'shortcuts-clicked': { run: function(isMac){
    const showShortcutsHelp = require('./components/views/shortcuts-help_display');
    showShortcutsHelp({
      isMac: isMac,
      //The project's, not the editor's: the list is of what this project's keys do, so it reads the
      //same whether the caret happens to be in the script or in a note beside it - the same call
      //the Outliner makes for the same reason.
      isScreenplay: project.isScreenplay(),
      bindings: shortcutBindings,
      onSave: applyShortcutChanges
    });
  } },
  'outliner-clicked': { run: function(){
    const showOutliner = require('./components/views/outliner_display');
    //A screenplay project is outlined by scene rather than by document - its Chapters list holds
    //only the script - so the Outliner is handed the script to break down. The project's, not the
    //editor's: the outline is of the screenplay wherever the caret happens to be, the same way the
    //sidebar's scene rows are.
    return showOutliner(project, userSettings, project.isScreenplay() ? scriptChapter() : null);
  } },
  'convert-tabs-clicked': { run: function(){
    const showTabOptions = require('./components/views/convert-tabs-display');
    showTabOptions(project, detached(function(){
      return displayChapterByIndex(project.activeChapterIndex);
    }));
  } },
  'convert-substitutions-clicked': { run: function(){
    const showSubstitutionOptions = require('./components/views/convert-substitutions_display');
    showSubstitutionOptions(project, detached(function(){
      return displayChapterByIndex(project.activeChapterIndex);
    }));
  } },
  'about-clicked': { run: function(appVersion){
    const showAbout = require('./components/views/about_display');
    return showAbout(appVersion, platformInfo, proceedOrConfirmSave);
  } },
  'exit-app-clicked': { run: function(){ proceedOrConfirmSave(exitApp, true); } },
  //Only ever sent on Linux - index.js does not put the menu item anywhere else. Same shape as Exit
  //because it has the same consequence for unsaved work.
  'reboot-clicked': { run: function(){
    const displayRebootConfirmation = require('./components/views/reboot-confirmation_display');
    displayRebootConfirmation(function(){ proceedOrConfirmSave(rebootMachine, true); });
  } },
  //Linux only, like Reboot, and asks the same way with its own warning.
  'shutdown-clicked': { run: function(){
    const displayRebootConfirmation = require('./components/views/reboot-confirmation_display');
    displayRebootConfirmation(function(){ proceedOrConfirmSave(shutdownMachine, true); },
      'This will shut down your computer, not the program. Continue?');
  } },
  'save-copy-clicked': { run: function(){ saveProjectCopy(); } },
  'help-doc-clicked': { run: function(){ return openHelpDoc(); } },
  'renumber-chapters-clicked': { run: function(){
    const showRenumberChapters = require('./components/views/renumber-chapters_display');
    showRenumberChapters(project, detached(function(){
      updateFileList();
      return displayChapterByIndex(project.activeChapterIndex);
    }));
  } },
  'send-via-email-clicked': { run: function(){
    const showEmailOptions = require('./components/views/email-doc_display');
    return showEmailOptions(project, userSettings, platform, editorQuill);
  } },
  'view-error-log-clicked': { run: function(){
    const showErrorLog = require('./components/views/error-log_display');
    return showErrorLog(userSettings, platform);
  } },
  'file-manager-clicked': { run: function(){
    const showFileManager = require('./components/views/file-manager_display');
    return showFileManager(sysDirectories, project.directory);
  } },
  'wifi-manager-clicked': { run: function(){
    const showWifiManager = require('./components/views/wifi-manager_display');
    showWifiManager();
  } },
  'bluetooth-manager-clicked': { run: function(){
    const showBluetoothManager = require('./components/views/bluetooth-manager_display');
    showBluetoothManager();
  } },
  //Only ever sent on Linux - app-menu.js puts the item nowhere else.
  'wifi-transfer-clicked': { run: function(){
    const showWifiTransfer = require('./components/views/wifi-transfer_display');
    showWifiTransfer(project, userSettings, editorQuill, sysDirectories, {
      importFile: function(filepath, fileTypeId){
        showImportDialog({ filepaths: [filepath], fileTypeId: fileTypeId });
      },
      //A restored backup opens the way Restore Backup's does: unsaved changes are offered a save
      //first.
      openProject: function(projectPath){
        proceedOrConfirmSave(detached(function(){ return openProjectAt(projectPath); }));
      }
    });
  } },
  'save-backup-clicked': { run: function(){
    const { backupProject } = require('./components/controllers/backup-project');
    backupProject(project, userSettings, sysDirectories.docs, alertBackupResult);
  } },
  //The unsaved-changes prompt waits until a backup has actually been restored: asking on the way
  //in would interrupt a writer who only meant to look at the list.
  'restore-backup-clicked': { run: function(){
    const showRestoreBackup = require('./components/views/restore-backup_display');
    return showRestoreBackup(project, userSettings, function(projectPath){
      proceedOrConfirmSave(detached(function(){ return openProjectAt(projectPath); }));
    });
  } },
  'settings-clicked': { run: function(){
    const showSettings = require('./components/views/settings_display');
    return showSettings(userSettings, autosaver, sysDirectories, detached(autosaveProject), function(){
      setDarkMode();
      updateFonts();
      updateLineHeight();
      autocorrectRules = resolveAutocorrectSetting();
      refreshPageMarks();
    }, platformInfo);
  } },
  'dictionaries-clicked': { run: function(){
    const showDictionaries = require('./components/views/dictionaries_display');
    return showDictionaries(userSettings, project, function(){
      setSelectedDictionaries(userSettings.spellcheckDictionaries);
      setProjectWords(project.projectDictionary);
      releaseSpellchecker();
    });
  } },
  'corkboard-clicked': { run: function(){
    const showCorkboard = require('./components/views/corkboard_display');
    return showCorkboard(project, platformInfo);
  } },
  'screenplay-names-clicked': { run: async function(){
    //Refused rather than shown empty for a novel: the lists are read from cues and scene headings,
    //and a novel has neither. The menu leaves the item out of a novel's Tools entirely - this is
    //for the command that arrives anyway, from an accelerator on a menu built before the project
    //changed, and reads the same way every other blocked tool does.
    if(!project.isScreenplay()){
      const showBlockedActionAlert = require('./components/views/blocked-action_display');
      return showBlockedActionAlert('Characters/Locations lists the names a screenplay is written'
        + ' with - its cues and its scene headings - so it is for a screenplay project.');
    }

    const showScreenplayNames = require('./components/views/screenplay-names_display');
    return showScreenplayNames(project, await screenplayNamesView());
  } },
  'tab-indent-paragraphs-clicked': { run: function(){
    const showTabIndentParagraphs = require('./components/views/tab-indent-paragraphs_display');
    showTabIndentParagraphs(project, detached(function(){
      return displayChapterByIndex(project.activeChapterIndex);
    }));
  } },
  'center-all-heads-clicked': { run: async function(){
    const { centerAllHeadingsInAllChaps } = require('./components/controllers/center-all-heads');
    await centerAllHeadingsInAllChaps(project);
    await displayChapterByIndex(project.activeChapterIndex);
  } }
};

//Phase 9a: these go through platform.on() rather than the raw ipc channel. Two things change with
//them, both worth knowing before reading the handlers below.
//
//A handler is called with the payload arguments only - preload.js drops the event object that used
//to arrive first, because forwarding it would hand the page `sender` and with it the whole ipc
//surface the bridge exists to withhold. So `function(e)` and `slice(arguments, 1)` are gone: the
//first argument is now the payload, where there is one.
//
//And the event name is validated against platform.js's EVENTS at subscribe time. A channel name
//that drifts from what index.js sends used to be silent - a menu item that simply did nothing, with
//nothing anywhere saying why. It now throws here, at startup, out of the first pass through this
//file.
//What the menus offer a screenplay - docs/screenplay-plan.md, "What the menus offer". Two kinds of
//refusal, told apart by what they are about: the chapter tools want a prose *document* in the
//editor (a Reference note beside a script is one), and the manuscript-wide conversions want a
//novel *project*. Everything else works on a script as it stands - Add New Chapter included, which
//makes a Reference document there (see addNewChapter). The menu itself disables these items from
//the same two lists (app-menu.js, told the mode by syncAppMenu); this is the answer for a command
//that reaches here anyway - a shortcut, an accelerator on a menu built before the mode arrived.
//app-menu.test.js holds the two sets of lists to each other.
//Delete Chapter and Restore Deleted Chapter are not here: on a script they act on scenes - see
//moveToTrash and restoreFromTrash.
const PROSE_DOCUMENT_ONLY = {
  'split-chapter-clicked': 'Split Chapter',
  'headings-to-chaps-clicked': 'Break Headings Into Chapters'
};

const NOVEL_PROJECT_ONLY = {
  'compile-clicked': 'Compile',
  'renumber-chapters-clicked': 'Renumber Chapters',
  'convert-first-lines-clicked': 'Convert First Lines To Titles',
  'convert-italics-clicked': 'Convert Marked Italics',
  'convert-tabs-clicked': 'Convert Marked Tabs',
  'tab-indent-paragraphs-clicked': 'Tab-Indent Paragraphs',
  'center-all-heads-clicked': 'Center All Headings'
};

function menuItemBlockedFor(channel){
  if(PROSE_DOCUMENT_ONLY[channel] && editorMode() === 'screenplay')
    return PROSE_DOCUMENT_ONLY[channel] + ' works on chapters, not on a screenplay. Select a Reference document to use it, or use Export for the script.';

  if(NOVEL_PROJECT_ONLY[channel] && project.isScreenplay())
    return NOVEL_PROJECT_ONLY[channel] + ' is for a novel project. A screenplay is one script, exported through File > Export.';

  return null;
}

Object.keys(menuCommands).forEach(function(channel){
  var command = menuCommands[channel];
  platform.on(channel, function(){
    if(command.requiresFocus && !editorHasFocus())
      return;

    var blocked = menuItemBlockedFor(channel);
    if(blocked){
      require('./components/views/blocked-action_display')(blocked);
      return;
    }
    //Wrapped because several of these are async now and nothing reads what a menu channel returns
    //- see detached(). The promise is handed back anyway: the bridge ignores it, but a test can
    //await the handler instead of guessing how many ticks the command needs.
    return detached(command.run)(...arguments);
  });
});

//Takes its own argument (the opened file's path) and has a distinct multi-branch shape - handling
//a chapter missing from disk mirrors openAProject()'s own file-dialog callback - so it is kept as
//an ordinary handler rather than forced into the single-argument shape above.
platform.on('file-opened-from-outside-warewoolf', detached(async function(fPath){
  if (fPath) {
    var missingChaps = await project.loadFile(fPath);
    if(await projectFailedToLoad(fPath))
      return;
    //A .woolf double-clicked in the file manager reaches this rather than openAProject, and a
    //shipped one has to come up read-only here too.
    project.isReadOnly = isInsideInstallDirectory(fPath);
    if(missingChaps.length > 0){
      const promptForMissingPups = require('./components/views/missing-pups_display');
      await promptForMissingPups(project, function(resp){
        displayProject().catch(reportDetachedFailure);
      });
    }
    else{
      await displayProject();
    }
    userSettings.lastProject = fPath;
    userSettings.save();
  }

}));
