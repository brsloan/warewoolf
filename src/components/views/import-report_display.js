const { closePopups, createButton, removeElementsByClass, describeDialog } = require('../controllers/utils');

//What an import left out or changed, shown once its chapters are in. `reports` is the list
//import.js's finish callback hands over - one per file that had anything to say, each
//{ imported, omitted, changed } as scrivener-import.js's describeReport builds it. Shown after the
//import rather than as a question before it: the writer has already chosen the file, and what
//they need now is to know where to look, with the chapters in front of them to look at.
function showImportReport(reports){
  if(!Array.isArray(reports) || reports.length === 0)
    return;

  removeElementsByClass('popup');
  var popup = document.createElement('div');
  popup.classList.add('popup');

  var popupTitle = document.createElement('h1');
  popupTitle.innerText = 'Import Finished';
  popup.appendChild(popupTitle);
  describeDialog(popup, popupTitle);

  reports.forEach(function(report){
    var imported = document.createElement('p');
    imported.innerText = report.imported;
    popup.appendChild(imported);

    appendList(popup, 'Not imported, because WareWoolf has no place for it:', report.omitted);
    appendList(popup, 'Changed to fit:', report.changed);
  });

  var okBtn = createButton('OK');
  okBtn.onclick = function(){
    closePopups();
  };
  popup.appendChild(okBtn);

  document.body.appendChild(popup);
  okBtn.focus();
}

function appendList(popup, heading, lines){
  if(!lines || lines.length === 0)
    return;

  var label = document.createElement('p');
  label.innerText = heading;
  popup.appendChild(label);

  var list = document.createElement('ul');
  lines.forEach(function(line){
    var item = document.createElement('li');
    item.innerText = line;
    list.appendChild(item);
  });
  popup.appendChild(list);
}

module.exports = showImportReport;
