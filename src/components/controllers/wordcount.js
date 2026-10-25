//Async because a chapter whose text is not already in memory has to be read off disk, which now
//goes through the platform facade. countWords/convertToPlainText below stay pure - they are the
//parts every caller actually reuses.
async function getTotalWordCount(project){
  var total = 0;
  for(let i = 0; i < project.chapters.length; i++){
      var text = convertToPlainText(await project.chapters[i].getContentsOrFile());
      total += countWords(text);
  }
  return total;
}

//Splits on any whitespace (tabs and non-breaking spaces included) plus em dashes and double
//hyphens, then counts only the pieces holding a letter or digit, so a scene-break "#", a lone
//"…" or a stray dash is not mistaken for a word.
function countWords(s){
  return s.split(/\s+|—|--/)
  .filter(function(n) { return /[\p{L}\p{N}]/u.test(n) }).length;
}

function convertToPlainText(delt){
  if(!delt || !delt.ops) return '';
  var text = '';
  delt.ops.forEach(op => {
    if(typeof op.insert === 'string')
      text += op.insert;
  });
  return text;
}

module.exports = {
  getTotalWordCount,
  countWords,
  convertToPlainText
}