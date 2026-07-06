/* Language switching: toggles visibility of inline [data-lang] blocks,
   translates UI chrome via [data-i18n], and remembers the choice. */
(function () {
  "use strict";

  var STORAGE_KEY = "dod-lang";
  var SUPPORTED = ["en", "ja", "vi"];
  var DEFAULT_LANG = "en";

  var UI_STRINGS = {
    en: {
      "site.title": "Data-Oriented Design",
      "nav.contents": "Contents",
      "nav.toc": "On this page",
      "home.kicker": "Free online edition",
      "home.title": "Data-Oriented Design",
      "home.lead": "A hands-on approach to structuring software around the data it transforms, rather than the objects that pretend to model it. This site is an unofficial, community-formatted reader for the free online edition of the book, with English, Japanese and Vietnamese translations.",
      "home.original-link": "View the original online edition",
      "home.chapters": "Chapters",
      "home.placeholder": "More chapters coming soon",
      "pager.prev": "Previous",
      "pager.next": "Next",
      "pager.contents": "Contents",
      "footer.notice": "Unofficial reader edition of “Data-Oriented Design” by Richard Fabian. This is the free, online, reduced version; some inessential chapters are excluded, but the essentials for learning data-oriented design are present. Formatting and translations (Japanese / Vietnamese) on this site are community-made and may contain errors — refer to the original for authoritative wording.",
      "footer.sourcecode": "Reference source code on GitHub",
      "footer.buy": "Buy the paper book on Amazon",
      "footer.contact": "Send feedback",
      "footer.original": "Original online edition"
    },
    ja: {
      "site.title": "データ指向設計",
      "nav.contents": "目次",
      "nav.toc": "このページの内容",
      "home.kicker": "無料オンライン版",
      "home.title": "データ指向設計",
      "home.lead": "オブジェクトでモデル化するのではなく、変換対象となる「データ」を中心にソフトウェアを組み立てるための実践的アプローチ。本サイトは書籍の無料オンライン版を非公式に整形し、英語・日本語・ベトナム語の翻訳を添えたものです。",
      "home.original-link": "元のオンライン版を見る",
      "home.chapters": "章一覧",
      "home.placeholder": "続きの章は準備中です",
      "pager.prev": "前へ",
      "pager.next": "次へ",
      "pager.contents": "目次",
      "footer.notice": "本ページはRichard Fabian著『Data-Oriented Design』の非公式リーダー版です。無料公開されている縮小版オンライン版を元にしており、一部の章は省略されていますが、データ指向設計を学ぶための要点は含まれています。本サイトの整形および日本語・ベトナム語訳は有志による翻訳であり、誤りを含む可能性があります。正確な内容は原文をご参照ください。",
      "footer.sourcecode": "GitHubで参照コードを見る",
      "footer.buy": "Amazonで紙の本を購入",
      "footer.contact": "フィードバックを送る",
      "footer.original": "元のオンライン版"
    },
    vi: {
      "site.title": "Thiết Kế Hướng Dữ Liệu",
      "nav.contents": "Mục lục",
      "nav.toc": "Nội dung trang này",
      "home.kicker": "Bản online miễn phí",
      "home.title": "Thiết Kế Hướng Dữ Liệu",
      "home.lead": "Một cách tiếp cận thực dụng để xây dựng phần mềm xoay quanh dữ liệu cần biến đổi, thay vì các đối tượng chỉ mô phỏng dữ liệu đó. Đây là bản đọc không chính thức, được trình bày lại từ bản online miễn phí của cuốn sách, kèm bản dịch tiếng Anh, Nhật và Việt.",
      "home.original-link": "Xem bản online gốc",
      "home.chapters": "Các chương",
      "home.placeholder": "Các chương tiếp theo sẽ sớm được thêm vào",
      "pager.prev": "Trước",
      "pager.next": "Tiếp theo",
      "pager.contents": "Mục lục",
      "footer.notice": "Đây là bản đọc không chính thức của cuốn “Data-Oriented Design” của Richard Fabian. Đây là bản rút gọn, miễn phí, công bố online; một số chương không thiết yếu bị lược bỏ, nhưng phần cốt lõi để học thiết kế hướng dữ liệu vẫn còn đầy đủ. Phần trình bày lại và bản dịch (tiếng Nhật / tiếng Việt) trên trang này do cộng đồng thực hiện và có thể còn sai sót — hãy tham khảo bản gốc để có nội dung chính xác nhất.",
      "footer.sourcecode": "Xem mã nguồn tham khảo trên GitHub",
      "footer.buy": "Mua sách giấy trên Amazon",
      "footer.contact": "Gửi phản hồi",
      "footer.original": "Bản online gốc"
    }
  };

  function getStoredLang() {
    try {
      var stored = window.localStorage.getItem(STORAGE_KEY);
      if (stored && SUPPORTED.indexOf(stored) !== -1) return stored;
    } catch (e) { /* localStorage unavailable */ }
    return null;
  }

  function detectBrowserLang() {
    var nav = (navigator.language || navigator.userLanguage || "").toLowerCase();
    if (nav.indexOf("ja") === 0) return "ja";
    if (nav.indexOf("vi") === 0) return "vi";
    return DEFAULT_LANG;
  }

  function applyLanguage(lang) {
    if (SUPPORTED.indexOf(lang) === -1) lang = DEFAULT_LANG;

    document.documentElement.setAttribute("lang", lang);
    document.documentElement.setAttribute("data-active-lang", lang);

    var blocks = document.querySelectorAll("[data-lang]");
    for (var i = 0; i < blocks.length; i++) {
      var el = blocks[i];
      if (el.getAttribute("data-lang") === lang) {
        el.classList.add("lang-active");
      } else {
        el.classList.remove("lang-active");
      }
    }

    var dict = UI_STRINGS[lang] || UI_STRINGS[DEFAULT_LANG];
    var strings = document.querySelectorAll("[data-i18n]");
    for (var j = 0; j < strings.length; j++) {
      var node = strings[j];
      var key = node.getAttribute("data-i18n");
      if (dict[key]) node.textContent = dict[key];
    }

    var buttons = document.querySelectorAll(".lang-switch button[data-set-lang]");
    for (var k = 0; k < buttons.length; k++) {
      var btn = buttons[k];
      btn.setAttribute("aria-pressed", String(btn.getAttribute("data-set-lang") === lang));
    }

    try { window.localStorage.setItem(STORAGE_KEY, lang); } catch (e) { /* ignore */ }
  }

  function setLanguage(lang) {
    applyLanguage(lang);
  }

  function init() {
    var buttons = document.querySelectorAll(".lang-switch button[data-set-lang]");
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].addEventListener("click", function (event) {
        setLanguage(event.currentTarget.getAttribute("data-set-lang"));
      });
    }

    var initialLang = getStoredLang() || detectBrowserLang();
    applyLanguage(initialLang);
  }

  window.DOD_I18N = { setLanguage: setLanguage, SUPPORTED: SUPPORTED };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
