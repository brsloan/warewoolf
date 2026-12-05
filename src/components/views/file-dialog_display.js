const { closePopupDialogs, createButton, sanitizeFilenameWithExt, describeDialog } = require('../controllers/utils');
const { getFileList, getParentDirectory } = require('../controllers/file-manager');
const { attachDriveShortcuts, isDriveOption } = require('./drive-shortcuts_display');

function stopDefaultPropagation(keyEvent){
  keyEvent.preventDefault();
  keyEvent.stopPropagation();
}

//Async now that listing a directory goes through the platform facade. The popup is only appended
//to the DOM once the initial listing has landed - render.test.js's docsDir comment documents why
//that directory has to actually exist: the listing this waits on reads it for real, just a tick
//later than it used to.
async function showFileDialog(options, callback){
    var popup = document.createElement("div");
    popup.classList.add("popup-dialog");

    var dialogTitle = document.createElement('h3');
    dialogTitle.innerText = options.title;
    describeDialog(popup, dialogTitle);
    popup.appendChild(dialogTitle);

    var currentDirDisplay = document.createElement("p");
    currentDirDisplay.innerText = options.defaultPath;
    popup.appendChild(currentDirDisplay);

    var selectFieldsContainer = document.createElement("div");
    selectFieldsContainer.classList.add("file-select-container");
    popup.appendChild(selectFieldsContainer);

    var dirShortcutSelect = document.createElement("select");
    dirShortcutSelect.classList.add("file-dir-shortcuts");
    dirShortcutSelect.setAttribute('aria-label', 'Folder shortcuts');
    dirShortcutSelect.size = 20;
    selectFieldsContainer.appendChild(dirShortcutSelect);
    dirShortcutSelect.addEventListener('keydown', async function(e){
        if(e.key === "Enter"){
            await openSelectedShortcut();
        }
        else if(e.key === "ArrowRight"){
            fileListSelect.focus();
        }
    });
    //Double-click does what Enter does, for anyone navigating with a mouse (issue #11).
    dirShortcutSelect.addEventListener('dblclick', openSelectedShortcut);

    async function openSelectedShortcut(){
        var selected = dirShortcutSelect.selectedOptions[0];
        if(selected && !isDriveOption(selected))
            await populateFileList(selected.value, fileListSelect, currentDirDisplay, options.filters[filterSelect.value]);
    }

    var fileListSelect = document.createElement("select");
    fileListSelect.multiple = true;
    fileListSelect.classList.add("file-manager-list");
    fileListSelect.setAttribute('aria-label', 'Files');
    selectFieldsContainer.appendChild(fileListSelect);

    var drives = attachDriveShortcuts(dirShortcutSelect, {
      browse: function(dirPath){
        return populateFileList(dirPath, fileListSelect, currentDirDisplay, options.filters[filterSelect.value]);
      },
      currentDirectory: function(){ return currentDirDisplay.innerText; }
    });
    popup.appendChild(drives.status);

    var filenameIn = document.createElement('input');
    filenameIn.classList.add('save-input');
    filenameIn.setAttribute('aria-label', 'File name');

    if(options.dialogType == 'save'){
      //Only append filenameInput if in save mode
      filenameIn.type = 'text';
      //`options.defaultFilename` is a name to start from (a screenplay export starts from the
      //project title); without one the box holds only the extension, as Save As always has.
      var extension = (options.filters && options.filters.length > 0) ? "." + options.filters[0].extensions[0] : "";
      filenameIn.value = (typeof options.defaultFilename === 'string' && options.defaultFilename.trim() !== ''
        ? options.defaultFilename.trim() : '') + extension;
      popup.appendChild(filenameIn);

      fileListSelect.onchange = function(){
        if(fileListSelect.selectedOptions[0].dataset.filetype == 'file')
          filenameIn.value = fileListSelect.value;
      };

      filenameIn.addEventListener('keydown', function(e){
        if(e.key === 'Enter'){
          stopDefaultPropagation(e);
          saveSelectedFile();
        }
      });

      popup.appendChild(document.createElement('br'));
    }

    var filterSelect = getFilterSelect(options.filters);
    filterSelect.onchange = async function(){
      await populateFileList(currentDirDisplay.innerText, fileListSelect, currentDirDisplay, options.filters[filterSelect.value])
    }
    filterSelect.classList.add('save-input');
    popup.appendChild(filterSelect);

    popup.appendChild(document.createElement('br'));

    if(options.dialogType == 'open'){
      var openBtn = createButton('Open');
      openBtn.onclick = function(){
        openSelectedFile();
      }
      popup.appendChild(openBtn);
    }
    else if(options.dialogType == 'save'){
      var saveBtn = createButton('Save');
      saveBtn.onclick = function(){
        saveSelectedFile();
      }
      popup.appendChild(saveBtn);
    }
    else if(options.dialogType == 'chooseDirectory'){
      console.log('in choose dir');
      var chooseBtn = createButton('Choose Displayed Directory');
      chooseBtn.onclick = function(){
        openSelectedDir();
      }
      popup.appendChild(chooseBtn);
    }

    var close = createButton("Close");
    close.onclick = function(){
        closePopupDialogs();
    };
    popup.appendChild(close);

    var filesToBeCut = [];
    var filesToBeCopied = [];

    fileListSelect.addEventListener('keydown', async function(e){
        if(e.key === "Enter"){
          e.preventDefault();
          await activateSelectedEntry();
        }
        else if(e.key === "ArrowLeft"){
            dirShortcutSelect.focus();
        }
    });
    //Double-click does what Enter does - "< Parent Directory" was unreachable by mouse (issue #11).
    fileListSelect.addEventListener('dblclick', activateSelectedEntry);

    async function activateSelectedEntry(){
        if(fileListSelect.selectedIndex === -1)
          return;
        var selectedFiletype = fileListSelect.options[fileListSelect.selectedIndex].dataset.filetype;
        if (selectedFiletype == "dir"){
            await populateFileList(currentDirDisplay.innerText + "/" + fileListSelect.value, fileListSelect, currentDirDisplay, options.filters[filterSelect.value]);
        }
        else if(fileListSelect.value == "uplevel"){
            await populateFileList(getParentDirectory(currentDirDisplay.innerText), fileListSelect, currentDirDisplay, options.filters[filterSelect.value]);
        }
        else if(selectedFiletype == 'file'){
          if(options.dialogType == 'open')
            openSelectedFile();
          else if(options.dialogType == 'save')
            saveSelectedFile();
          else if(options.dialogType == 'chooseDirectory')
            openSelectedDir();
        }
    }

    populateShortcutsList(options.bookmarkedPaths, options.projectDirectory, dirShortcutSelect);
    await populateFileList(options.defaultPath, fileListSelect, currentDirDisplay, options.filters[filterSelect.value]);

    document.body.appendChild(popup);
    if(options.dialogType !== 'save')
      fileListSelect.focus();
    else {
      filenameIn.focus();
      filenameIn.setSelectionRange(0,0);
    }

    function saveSelectedFile(){
      closePopupDialogs();
      var checkedFilename = sanitizeFilenameWithExt(checkFilenameForExtension(filenameIn.value, options.filters[filterSelect.value]));
      console.log('Inputted filename ' + filenameIn.value + ' converted to ' + checkedFilename);
      callback(currentDirDisplay.innerText + '/' + checkedFilename);
    }

    function openSelectedFile(){
      closePopupDialogs();
      callback(collectionToArray(fileListSelect.selectedOptions, currentDirDisplay.innerText + '/'));
    }

    function openSelectedDir(){
      closePopupDialogs();
      callback(currentDirDisplay.innerText);
    }
}

function checkFilenameForExtension(filename, filter){
  var checkedFilename = '';
  console.log('checker running, input is: ' + filename);

  if(filename.includes('.') == false){
    console.log(filename + 'does not have a period, so add extension...');
    checkedFilename = filename + '.' + filter.extensions[0];
  }
  else {
    console.log(filename + 'DOES have a period, so split it...');
    var fnameParts = filename.split('.');
    console.log(fnameParts);
    if(filter.extensions.includes(fnameParts[fnameParts.length - 1]) == false){
      fnameParts.pop();
      checkedFilename = fnameParts.join('.') + '.' + filter.extensions[0];
    }
    else {
      checkedFilename = filename;
    }
  }

  return checkedFilename;
}

//The open project's own folder is offered alongside the standing bookmarks. It arrives as an
//option rather than being read off a bare `project` global, which is what this used to do - the
//app supplied one only as a side effect of render.js being loaded as a plain <script> tag.
function populateShortcutsList(shortcuts, projectDirectory, listElement){
    var cleanedProjDir = projectDirectory || "";
    if(cleanedProjDir.endsWith("/"))
        cleanedProjDir = cleanedProjDir.slice(0,-1);

    if(cleanedProjDir != "" && shortcuts.includes(cleanedProjDir) == false)
        shortcuts.push(cleanedProjDir);

    for(var i=0;i<shortcuts.length;i++){
        var shortcut = document.createElement("option");
        shortcut.value = shortcuts[i];
        shortcut.innerText = "> " + shortcuts[i].split("/").pop();
        listElement.appendChild(shortcut);
    }
}

async function populateFileList(directoryPath, listElement, currentDirDisplay, filter = null){
    currentDirDisplay.innerText = directoryPath;

    listElement.innerHTML = "";

    //getFileList resolves undefined when the listing fails - a drive pulled out while it was showing.
    var files = (await getFileList(directoryPath)) || [];

    //A filter's `packages` are folder extensions that are one document to the writer - a Scrivener
    //project is a ".scriv" folder, and the Mac's Finder shows it as a single file you cannot open.
    //So a matching folder is listed and opened as a file: Enter chooses it rather than going inside.
    var packages = (filter && filter.packages) || [];
    files = files.map(function(file){
      if(file.isDirectory && packages.indexOf(getFileExtension(file.name).toLowerCase()) !== -1)
        return { name: file.name, isDirectory: false, isPackage: true };
      return file;
    });

    files.sort(function(a,b){
        return b.isDirectory - a.isDirectory;
    });

    if(filter){
      files = files.filter(function(file, index, arr){
        var match = file.isDirectory || !!file.isPackage;
        if(match == false){
          var fileExt = getFileExtension(file.name);
          var counter = 0;
          while(match == false && counter < filter.extensions.length){
            if(fileExt == filter.extensions[counter])
              match = true;
            counter++;
          }
        }
        return match;
      });
    }

    var parentDir = document.createElement("option");
    parentDir.value = "uplevel";
    parentDir.innerText = "< Parent Directory";
    listElement.appendChild(parentDir);


    for(var i=0;i<files.length;i++){
        var filename = document.createElement("option");
        filename.value = files[i].name;
        filename.innerText = (files[i].isDirectory ? "> " : "") + files[i].name;
        filename.dataset.filetype = files[i].isDirectory ? "dir" : "file";

        listElement.appendChild(filename);
    }

    parentDir.selected = true;
}

function getFilterSelect(filters){
  var filterSelect = document.createElement('select');
  filterSelect.setAttribute('aria-label', 'File type');

  if(filters == null || filters.length == 0){
    var filterOp = document.createElement('option');
    filterOp.value = -1;
    filterOp.innerText = 'All Files (*.*)';
    filterSelect.appendChild(filterOp);
  }
  else {
    for(var i=0;i<filters.length;i++){
      var filterOp = document.createElement('option');
      filterOp.value = i;
      filterOp.innerText = filters[i].name + ' (*.' + (filters[i].packages || []).concat(filters[i].extensions).join(', *.') + ')';
      filterSelect.appendChild(filterOp);
    }
  }

  return filterSelect;
};

function getFileExtension(fname){
  var segs = fname.split('.');
  return segs[segs.length - 1];
}

function collectionToArray(coll, pre = ''){
  var arr = [];
  for(var i=0;i<coll.length;i++){
    arr.push(pre + coll[i].value)
  }
  return arr;
}

module.exports = showFileDialog;
