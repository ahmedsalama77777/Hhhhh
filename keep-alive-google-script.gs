// سكربت Google Apps Script لمنع نوم البوت 24 ساعة — مجاني بالكامل بدون بطاقة دفع
// الخطوات: افتح https://script.google.com بحساب جوجل -> مشروع جديد -> الصق الكود -> شغّل setupAutoPing مرة واحدة

var BOT_PULSE_URL = 'https://YOUR-BOT-URL.onrender.com/pulse';

function pingBot() {
  for (var attempt = 0; attempt < 2; attempt++) {
    try {
      var res = UrlFetchApp.fetch(BOT_PULSE_URL, {
        method: 'get',
        muteHttpExceptions: true,
      });
      Logger.log('Pulse HTTP code: ' + res.getResponseCode());
      if (res.getResponseCode() < 500) break;
    } catch (e) {
      Logger.log('Pulse retry error: ' + e);
    }
    Utilities.sleep(2000);
  }
}

function setupAutoPing() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'pingBot') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger('pingBot')
    .timeBased()
    .everyMinutes(5)
    .create();
  pingBot();
}
