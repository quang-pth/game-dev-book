/* Language switching: toggles visibility of inline [data-lang] blocks,
   translates UI chrome via [data-i18n], and remembers the choice. */
(function () {
  "use strict";

  var STORAGE_KEY = "reader-lang";
  var LEGACY_STORAGE_KEY = "dod-lang"; // pre-multi-book key, still honoured
  var SUPPORTED = ["en", "ja", "vi"];
  var DEFAULT_LANG = "en";

  var UI_STRINGS = {
    en: {
      "site.title": "Library",
      "nav.contents": "Contents",
      "nav.toc": "On this page",
      "library.kicker": "Reader",
      "library.title": "Library",
      "library.lead": "Choose a book to start reading. Chapters are shown in the language of the source; where a translation exists you can switch languages from the top bar.",
      "library.books": "Books",
      "library.empty": "No books yet.",
      "book.chapters": "Chapters",
      "pager.prev": "Previous",
      "pager.next": "Next",
      "pager.contents": "Contents",
      "footer.library": "Back to the library",
      "footer.library-notice": "Unofficial reader. All books remain the property of their respective authors and publishers.",
      "footer.auto": "This edition was converted automatically from the book’s source file. Layout, tables, code and figures may contain errors — refer to the original for authoritative content."
    },
    ja: {
      "site.title": "ライブラリ",
      "nav.contents": "目次",
      "nav.toc": "このページの内容",
      "library.kicker": "リーダー",
      "library.title": "ライブラリ",
      "library.lead": "読みたい本を選んでください。本文は原文の言語で表示され、翻訳がある場合は上部のバーから言語を切り替えられます。",
      "library.books": "書籍一覧",
      "library.empty": "まだ本がありません。",
      "book.chapters": "章一覧",
      "pager.prev": "前へ",
      "pager.next": "次へ",
      "pager.contents": "目次",
      "footer.library": "ライブラリに戻る",
      "footer.library-notice": "非公式のリーダーです。すべての書籍の権利は、それぞれの著者および出版社に帰属します。",
      "footer.auto": "この版は書籍の元ファイルから自動変換されたものです。レイアウト、表、コード、図に誤りが含まれる場合があります。正確な内容は原本をご参照ください。"
    },
    vi: {
      "site.title": "Thư viện",
      "nav.contents": "Mục lục",
      "nav.toc": "Nội dung trang này",
      "library.kicker": "Trình đọc",
      "library.title": "Thư viện",
      "library.lead": "Chọn một cuốn sách để bắt đầu đọc. Nội dung hiển thị theo ngôn ngữ của bản gốc; nếu có bản dịch, bạn có thể đổi ngôn ngữ ở thanh trên cùng.",
      "library.books": "Sách",
      "library.empty": "Chưa có sách nào.",
      "book.chapters": "Các chương",
      "pager.prev": "Trước",
      "pager.next": "Tiếp theo",
      "pager.contents": "Mục lục",
      "footer.library": "Về thư viện",
      "footer.library-notice": "Trình đọc không chính thức. Mọi cuốn sách vẫn thuộc quyền sở hữu của tác giả và nhà xuất bản tương ứng.",
      "footer.auto": "Bản này được chuyển đổi tự động từ tệp nguồn của cuốn sách. Bố cục, bảng, mã nguồn và hình minh họa có thể có lỗi — hãy tham khảo bản gốc để có nội dung chính xác nhất."
    }
  };

  function getStoredLang() {
    try {
      var stored = window.localStorage.getItem(STORAGE_KEY) || window.localStorage.getItem(LEGACY_STORAGE_KEY);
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
