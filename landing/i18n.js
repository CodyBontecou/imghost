// Picks the page language from navigator.languages (falling back to English) and replaces
// the text of every [data-i18n] element with the matching string from /locales/<lang>.json.
// The English text stays in the HTML as the fallback, so the page works without this script.
(function () {
  var SUPPORTED = ['ar', 'bn', 'da', 'de', 'es', 'fi', 'fr', 'he', 'hi', 'hu', 'id', 'it', 'ja', 'ko',
    'nb', 'nl', 'pl', 'pt-BR', 'ru', 'sv', 'ta', 'th', 'tr', 'uk', 'ur', 'vi', 'zh-Hans', 'zh-Hant'];
  var RTL = { ar: 1, he: 1, ur: 1 };

  function pick(languages) {
    for (var i = 0; i < languages.length; i++) {
      var tag = String(languages[i]).replace('_', '-');
      var lower = tag.toLowerCase();
      var base = lower.split('-')[0];
      if (base === 'en') return 'en';
      if (base === 'zh') {
        return /hant|-tw|-hk|-mo/.test(lower) ? 'zh-Hant' : 'zh-Hans';
      }
      if (base === 'pt') return 'pt-BR';
      if (base === 'no' || base === 'nn') return 'nb';
      for (var j = 0; j < SUPPORTED.length; j++) {
        if (SUPPORTED[j].toLowerCase() === base) return SUPPORTED[j];
      }
    }
    return 'en';
  }

  function apply(messages) {
    var nodes = document.querySelectorAll('[data-i18n]');
    for (var i = 0; i < nodes.length; i++) {
      var value = messages[nodes[i].getAttribute('data-i18n')];
      if (typeof value === 'string' && value) nodes[i].textContent = value;
    }
  }

  var lang = pick(navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language || 'en']);
  if (lang === 'en') return;

  fetch('/locales/' + lang + '.json')
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (messages) {
      // An untranslated (empty) locale keeps the English text, so don't switch lang/dir either.
      if (!messages || !Object.keys(messages).some(function (k) { return typeof messages[k] === 'string' && messages[k]; })) return;
      document.documentElement.lang = lang;
      document.documentElement.dir = RTL[lang] ? 'rtl' : 'ltr';
      apply(messages);
      window.addEventListener('load', function () { apply(messages); });
    })
    .catch(function () { /* keep the English text */ });
})();
