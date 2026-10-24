//Scrivener project -> chapters. A .scriv is a folder, not a file: a .scrivx binder (XML naming every
//document, in order, with its title and type) beside the documents themselves, each an RTF file
//with an optional plain-text synopsis and RTF notes. Two layouts are in circulation, and the
//binder is the same shape in both:
//
//  Scrivener 3 (Mac and Windows)       Files/Data/<UUID>/content.rtf, synopsis.txt, notes.rtf,
//                                      content.comments (the text of linked comments and footnotes)
//  Scrivener 2 (Mac), 1 (Windows)      Files/Docs/<ID>.rtf, <ID>_synopsis.txt, <ID>_notes.rtf
//
//The Manuscript (Scrivener's "Draft" folder) is the book, so it becomes the chapters; the rest of
//the binder - Research, character sheets, anything at the top level - can come in as Reference
//documents; the Trash never does. Each chapter keeps its synopsis as its summary and its document
//notes as its notes.
//
//Scrivener supports far more than a chapter can hold, so like html-import.js this strips what has
//no home here - but unlike it, it says so: buildScrivenerImport returns a report of what was left
//out or changed, which the import dialog shows once the chapters are in. A writer moving a whole
//project over has a lot more to lose than one imported web page, and should not find out by
//going looking.
const { logError } = require('./error-log');
const { convertRtfToDelta, plainTextOf } = require('./rtf-import');
const { namespaceFootnotes, reconcileFootnotes, containsFootnotes } = require('./reconcile-footnotes');
const { splitPath, join, stemOfPath } = require('./path-utils');
const { createPlatform } = require('./platform');
const { createIpcBacking } = require('./platform-ipc');

//readTextFile/listDirectory take no injected config - path is a full path - so this holds its own
//standing instance, the same reason epub-import.js/docx-import.js do.
var platform = createPlatform(createIpcBacking());

const TEXT_TYPES = { Text: true, Folder: true, DraftFolder: true, ResearchFolder: true };

//What a binder item that is not text is called in the report.
const FILE_TYPE_NAMES = { Image: 'image', PDF: 'PDF', WebArchive: 'web page', Other: 'other file' };

function importScrivener(filepath, options, cback){
  readProject(filepath).then(function(project){
    cback(buildScrivenerImport(project, options));
  }).catch(function(err){
    //Same policy as every other importer: logged, and reported as an empty result rather than
    //thrown, so the rest of a multi-file import keeps going.
    logError(err);
    cback({ metadata: { title: '', author: '' }, chapters: [], report: null });
  });
}

//The only part of this file that touches the disk: reads the binder, finds out which of each
//document's files exist, and hangs their text on the binder items as `item.files`. Everything after
//that is buildScrivenerImport's, and is pure.
async function readProject(filepath){
  var scrivxPath = await findScrivx(filepath);
  var projectDir = splitPath(scrivxPath).dir;
  var binder = parseBinder(await platform.readTextFile({ path: scrivxPath }));

  if(!binder)
    throw new Error('Not a Scrivener project: ' + scrivxPath + ' could not be read as a binder.');

  binder.name = stemOfPath(projectDir);

  var dataDir = join(projectDir, 'Files', 'Data');
  var docsDir = join(projectDir, 'Files', 'Docs');
  var dataEntries = await listNames(dataDir);
  var docsEntries = dataEntries.length > 0 ? [] : await listNames(docsDir);
  var docsSet = toSet(docsEntries);

  var items = [];
  forEachItem(binder.items, function(item){
    if(TEXT_TYPES[item.type])
      items.push(item);
  });

  for(var k = 0; k < items.length; k++){
    var item = items[k];

    if(dataEntries.length > 0){
      var itemDir = join(dataDir, item.uuid);
      var present = toSet(await listNames(itemDir));
      item.files = await readFiles(itemDir, present, {
        content: 'content.rtf', synopsis: 'synopsis.txt', notes: 'notes.rtf', comments: 'content.comments'
      });
    }
    else if(item.id != null){
      item.files = await readFiles(docsDir, docsSet, {
        content: item.id + '.rtf', synopsis: item.id + '_synopsis.txt', notes: item.id + '_notes.rtf'
      });
    }
  }

  var projectNotes = await readProjectNotes(join(projectDir, 'Files', 'ProjectNotes'));
  if(projectNotes)
    binder.items.push(projectNotes);

  binder.snapshots = (await listNames(join(projectDir, 'Snapshots'))).filter(function(name){
    return /\.snapshots?$/i.test(name) || /^[0-9A-F-]{36}/i.test(name);
  }).length;

  return binder;
}

//Before Scrivener 3, project notes lived outside the binder, as Files/ProjectNotes/Note-<ID>.rtf
//with an index.xml naming them. Scrivener 3 moves them into the binder as a "Project Notes" folder
//at the end when it upgrades a project, so this does the same, and an older project imports the
//way its upgraded copy would.
async function readProjectNotes(dir){
  var names = toSet(await listNames(dir));
  if(!names['index.xml'])
    return null;

  var index;
  try{
    index = parseXml(await platform.readTextFile({ path: join(dir, 'index.xml') }));
  }
  catch(err){
    logError(err);
    return null;
  }
  if(!index)
    return null;

  var notes = index.getElementsByTagName('Note');
  var children = [];

  for(var k = 0; k < notes.length; k++){
    var id = notes[k].getAttribute('ID');
    var files = await readFiles(dir, names, { content: 'Note-' + id + '.rtf' });
    children.push({ id: null, uuid: null, type: 'Text', title: childText(notes[k], 'Title'), tagged: false, children: [], files: files });
  }

  if(children.length === 0)
    return null;

  return { id: null, uuid: null, type: 'Folder', title: 'Project Notes', tagged: false, children: children, files: null };
}

//Accepts the .scrivx itself or the .scriv folder around it - the file dialog offers the first, but
//nothing stops a caller handing over the second.
async function findScrivx(filepath){
  if(/\.scrivx$/i.test(filepath))
    return filepath;

  var names = await listNames(filepath);
  var scrivx = names.find(function(name){ return /\.scrivx$/i.test(name); });
  if(!scrivx)
    throw new Error('Not a Scrivener project: no .scrivx binder in ' + filepath);
  return join(filepath, scrivx);
}

async function listNames(dir){
  try{
    var entries = await platform.listDirectory({ path: dir });
    return entries.map(function(entry){ return entry.name; });
  }
  catch(err){
    //A folder that is not there is an ordinary answer here - a Scrivener 2 project has no
    //Files/Data, an untouched document has no folder of its own.
    return [];
  }
}

async function readFiles(dir, present, names){
  var files = {};
  var keys = Object.keys(names);

  for(var k = 0; k < keys.length; k++){
    var name = names[keys[k]];
    files[keys[k]] = null;

    if(!present[name.toLowerCase()])
      continue;

    try{
      files[keys[k]] = await platform.readTextFile({ path: join(dir, name) });
    }
    catch(err){
      logError(err);
    }
  }

  return files;
}

function toSet(names){
  var set = {};
  names.forEach(function(name){ set[name.toLowerCase()] = true; });
  return set;
}

//The binder as a tree of { id, uuid, type, title, tagged, children }. `tagged` is whether the
//writer gave it a label, a status or keywords - Scrivener metadata with nowhere to go here.
function parseBinder(xml){
  var doc = parseXml(xml);
  if(!doc)
    return null;

  var root = doc.documentElement;
  if(!root || root.nodeName !== 'ScrivenerProject')
    return null;

  var binderEl = childElement(root, 'Binder');
  var properties = childElement(root, 'ProjectProperties');

  return {
    title: properties ? childText(properties, 'ProjectTitle') : '',
    author: properties ? childText(properties, 'FullName') : '',
    items: binderEl ? readItems(binderEl) : []
  };
}

function readItems(parent){
  return childElements(parent, 'BinderItem').map(function(el){
    var metadata = childElement(el, 'MetaData');
    var children = childElement(el, 'Children');
    var label = metadata ? childText(metadata, 'LabelID') : '';
    var status = metadata ? childText(metadata, 'StatusID') : '';

    return {
      id: el.getAttribute('ID'),
      uuid: el.getAttribute('UUID'),
      type: el.getAttribute('Type') || 'Text',
      title: childText(el, 'Title'),
      tagged: (label !== '' && label !== '-1') || (status !== '' && status !== '-1') || !!childElement(el, 'Keywords'),
      children: children ? readItems(children) : [],
      files: null
    };
  });
}

//Pure: the binder from parseBinder, with each text item's `files` filled in ({ content, synopsis,
//notes, comments }, each a string or null), into chapters and a report.
function buildScrivenerImport(binder, options){
  var opts = options || {};
  var report = createReport();
  var chapters = [];
  var reference = [];

  var draft = binder.items.find(function(item){ return item.type === 'DraftFolder'; });

  binder.items.forEach(function(item){
    if(item.type === 'DraftFolder'){
      //The Manuscript's own children are always units of their own, never merged: merging is how a
      //chapter folder's scenes come together, and the Manuscript is not a chapter.
      item.children.forEach(function(child){
        manuscriptUnits(child, report).forEach(function(unit){
          chapters.push(buildChapter(unit, opts, report));
        });
      });
      noteFiles(item, report);
    }
    else if(item.type === 'TrashFolder'){
      report.trashed += countDocuments(item.children);
      return;
    }
    else if(opts.includeReference === false){
      forEachItem([item], function(inner){
        if(isDocument(inner))
          report.skippedReference++;
        else
          noteFile(inner, report);
      });
    }
    else {
      forEachItem([item], function(inner){
        if(!TEXT_TYPES[inner.type]){
          noteFile(inner, report);
          return;
        }
        if(hasAnything(inner))
          reference.push(buildChapter({ title: inner.title, owner: inner, sources: [inner] }, opts, report, true));
      });
    }

    report.tagged += countTagged([item]);
  });

  if(!draft)
    report.noManuscript = true;

  report.snapshots = binder.snapshots || 0;
  report.chapters = chapters.length;
  report.reference = reference.length;

  var title = binder.title || binder.name || '';

  return {
    metadata: { title: title, author: binder.author || '' },
    chapters: chapters.concat(reference),
    report: describeReport(report, binder.name || title)
  };
}

//What one top-level Manuscript item becomes. A document is a chapter. A folder (or a document with
//documents under it) whose children are all plain documents is a chapter whose scenes they are -
//Scrivener's own novel template is exactly that, Manuscript > chapter folder > scenes. A folder
//holding folders is a part, not a chapter: its own text, if it has any, is a chapter of its own,
//and each of its children is worked out the same way.
function manuscriptUnits(item, report){
  if(!TEXT_TYPES[item.type]){
    noteFile(item, report);
    return [];
  }

  if(item.children.length === 0)
    return [{ title: item.title, owner: item, sources: [item] }];

  var isPart = item.children.some(function(child){ return child.children.length > 0; });

  if(!isPart){
    var sources = [item];
    item.children.forEach(function(child){
      if(TEXT_TYPES[child.type])
        sources.push(child);
      else
        noteFile(child, report);
    });
    return [{ title: item.title, owner: item, sources: sources }];
  }

  var units = [];
  if(hasText(item))
    units.push({ title: item.title, owner: item, sources: [item] });
  item.children.forEach(function(child){
    units = units.concat(manuscriptUnits(child, report));
  });
  return units;
}

function buildChapter(unit, opts, report, isReference){
  var ops = [];
  var notesOps = [];
  var synopses = [];
  var multiple = unit.sources.length > 1;
  var hasScene = false;

  if(opts.titleHeadings && !isReference)
    ops.push({ insert: unit.title || 'Untitled' }, { insert: '\n', attributes: { header: 1 } });

  unit.sources.forEach(function(source, k){
    var files = source.files || {};
    var comments = parseComments(files.comments);
    var converted = files.content ? convertRtfToDelta(files.content, { comments: comments }) : null;

    if(converted){
      addStats(report, converted.stats);
      var sceneOps = converted.delta.ops;
      //Every scene numbers its own footnotes from 1, so they are told apart before being joined;
      //the reconcile at the end gives the chapter its real numbering.
      if(multiple && containsFootnotes(converted.delta))
        sceneOps = namespaceFootnotes(converted.delta, 's' + k).ops;
      if(!isBlank(sceneOps)){
        //A blank line between scenes is how a scene break is written here - it is what compile's
        //Mark Scene Breaks turns into a centered "#".
        if(hasScene)
          ops.push({ insert: '\n' });
        ops = ops.concat(sceneOps);
        hasScene = true;
      }
    }

    var synopsis = normalizeSynopsis(files.synopsis);
    if(synopsis)
      synopses.push(synopsis);

    var sourceNotes = [];
    if(files.notes){
      var notes = convertRtfToDelta(files.notes);
      addStats(report, notes.stats);
      if(!isBlank(notes.delta.ops))
        sourceNotes = sourceNotes.concat(notes.delta.ops);
    }
    if(converted && converted.annotations.length > 0){
      converted.annotations.forEach(function(annotation){
        sourceNotes.push(annotationOp(annotation), { insert: '\n' });
      });
    }

    if(sourceNotes.length > 0){
      //Several documents' notes in one chapter need to say whose each is.
      if(multiple)
        notesOps.push({ insert: source.title || 'Untitled', attributes: { bold: true } }, { insert: '\n' });
      notesOps = notesOps.concat(sourceNotes);
    }
  });

  if(ops.length === 0)
    ops = [{ insert: '\n' }];

  var delta = { ops: ops };
  if(containsFootnotes(delta))
    delta = reconcileFootnotes(delta);

  //The folder's own synopsis is the chapter's; only a folder without one is summed up by its
  //scenes'. The summary is a single line in the Outliner, so the parts are run together.
  var ownSynopsis = normalizeSynopsis((unit.owner.files || {}).synopsis);

  var chapter = {
    title: unit.title || 'Untitled',
    delta: delta,
    summary: ownSynopsis || (synopses.length > 0 ? synopses.join(' ') : null),
    notes: notesOps.length > 0 ? { ops: notesOps } : null
  };
  if(isReference)
    chapter.list = 'reference';

  return chapter;
}

function annotationOp(annotation){
  if(annotation.kind === 'comment')
    return { insert: 'Comment' + (annotation.anchor ? ' on "' + annotation.anchor + '"' : '') + ': ' + annotation.text };
  return { insert: 'Annotation: ' + annotation.text };
}

//content.comments is an XML list of <Comment ID="..." Footnote="Yes|No"> elements, each holding the
//comment's text as RTF. Read as loosely as it can be - whatever is not understood here just leaves
//that comment unresolved, which the report counts.
function parseComments(xml){
  var comments = {};
  var doc = parseXml(xml);
  if(!doc)
    return comments;

  var elements = doc.getElementsByTagName('Comment');
  for(var k = 0; k < elements.length; k++){
    var el = elements[k];
    var id = el.getAttribute('ID');
    if(!id)
      continue;
    comments[id] = comments[id.toUpperCase()] = {
      delta: convertRtfToDelta(el.textContent || '').delta,
      footnote: /^yes$/i.test(el.getAttribute('Footnote') || '')
    };
  }

  return comments;
}

function normalizeSynopsis(text){
  if(typeof text !== 'string')
    return '';
  return text.replace(/\s+/g, ' ').trim();
}

function isBlank(ops){
  return plainTextOf(ops).trim() === '' && !ops.some(function(op){ return typeof op.insert !== 'string'; });
}

function hasText(item){
  return !!(item.files && item.files.content && !isBlank(convertRtfToDelta(item.files.content).delta.ops));
}

function hasAnything(item){
  var files = item.files || {};
  return hasText(item) || normalizeSynopsis(files.synopsis) !== '' || (!!files.notes && !isBlank(convertRtfToDelta(files.notes).delta.ops));
}

function isDocument(item){
  return TEXT_TYPES[item.type] && hasAnything(item);
}

function forEachItem(items, callback){
  items.forEach(function(item){
    callback(item);
    forEachItem(item.children, callback);
  });
}

function countDocuments(items){
  var count = 0;
  forEachItem(items, function(){ count++; });
  return count;
}

function countTagged(items){
  var count = 0;
  forEachItem(items, function(item){ if(item.tagged) count++; });
  return count;
}

//A non-text item anywhere a document was expected, and the non-text items under a Manuscript
//folder, are counted by kind.
//Counted once each however many ways they are reached - kept on the report rather than marked on
//the item, so building the same binder twice counts the same both times.
function noteFiles(item, report){
  forEachItem(item.children, function(inner){
    noteFile(inner, report);
  });
}

function noteFile(item, report){
  if(TEXT_TYPES[item.type] || report.counted.has(item))
    return;
  report.counted.add(item);
  var name = FILE_TYPE_NAMES[item.type] || FILE_TYPE_NAMES.Other;
  report.files[name] = (report.files[name] || 0) + 1;
}

function createReport(){
  return {
    chapters: 0, reference: 0, trashed: 0, skippedReference: 0, tagged: 0, snapshots: 0,
    noManuscript: false, files: {}, counted: new Set(),
    images: 0, tables: 0, links: 0, comments: 0, annotations: 0, highlights: 0, scripts: 0
  };
}

function addStats(report, stats){
  report.images += stats.images + stats.objects;
  report.tables += stats.tables;
  report.links += stats.links;
  report.comments += stats.comments;
  report.annotations += stats.annotations;
  report.highlights += stats.highlights;
  report.scripts += stats.scripts;
}

//The report as the writer reads it: a sentence on what came in, then what was left out and what
//was changed, one line each, with counts so they know where to look. Only what applies is listed.
function describeReport(report, projectName){
  var imported = 'Imported ' + plural(report.chapters, 'chapter') +
    (report.reference > 0 ? ' and ' + plural(report.reference, 'Reference document') : '') +
    (projectName ? ' from ' + projectName : '') + '.';

  var omitted = [];
  var changed = [];

  if(report.noManuscript)
    omitted.push('This project has no Manuscript folder, so nothing came in as a chapter.');

  var fileKinds = Object.keys(report.files);
  if(fileKinds.length > 0){
    omitted.push(fileKinds.map(function(kind){ return plural(report.files[kind], kind); }).join(', ') +
      ' from the binder. Only text documents can be imported.');
  }
  if(report.images > 0)
    omitted.push(plural(report.images, 'picture') + ' inside documents.');
  if(report.skippedReference > 0)
    omitted.push(plural(report.skippedReference, 'document') + ' outside the Manuscript (Research and the rest of the binder).');
  if(report.trashed > 0)
    omitted.push(plural(report.trashed, 'item') + ' in the Trash.');
  if(report.comments > 0)
    omitted.push(plural(report.comments, 'comment') + ' whose text could not be found.');
  if(report.highlights > 0)
    omitted.push('Highlighting (' + plural(report.highlights, 'place') + '). The text is kept.');
  if(report.scripts > 0)
    omitted.push('Superscript and subscript (' + plural(report.scripts, 'place') + '). The text is kept as ordinary text.');
  if(report.tagged > 0)
    omitted.push('Labels, status and keywords (on ' + plural(report.tagged, 'document') + ').');
  if(report.snapshots > 0)
    omitted.push('Snapshots (' + plural(report.snapshots, 'document') + ' had some).');
  omitted.push('Fonts, text sizes, colours, line spacing and Scrivener\'s compile settings. WareWoolf uses its own.');

  if(report.links > 0)
    changed.push(plural(report.links, 'link') + ' kept as text. The web addresses are gone.');
  if(report.tables > 0)
    changed.push(plural(report.tables, 'table') + ' turned into rows of text separated by "|".');
  if(report.annotations > 0)
    changed.push(plural(report.annotations, 'inline annotation or comment', 'inline annotations and comments') + ' moved into the chapter notes.');

  return { imported: imported, omitted: omitted, changed: changed };
}

function plural(n, word, pluralWord){
  return n + ' ' + (n === 1 ? word : (pluralWord || word + 's'));
}

function parseXml(text){
  if(typeof text !== 'string' || text.trim() === '')
    return null;

  try{
    var doc = new DOMParser().parseFromString(text, 'application/xml');
    return doc.getElementsByTagName('parsererror').length > 0 ? null : doc;
  }
  catch(err){
    logError(err);
    return null;
  }
}

function childElements(parent, name){
  var found = [];
  for(var k = 0; k < parent.childNodes.length; k++){
    var node = parent.childNodes[k];
    if(node.nodeType === 1 && node.nodeName === name)
      found.push(node);
  }
  return found;
}

function childElement(parent, name){
  return childElements(parent, name)[0] || null;
}

function childText(parent, name){
  var el = childElement(parent, name);
  return el ? (el.textContent || '').trim() : '';
}

module.exports = {
  importScrivener,
  readProject,
  parseBinder,
  buildScrivenerImport,
  describeReport
};
