import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { readableUrl } from "../src/readable-url.ts";

const O = "https://www.example.com";

describe("readableUrl", () => {
  test("パス・クエリ・フラグメントの日本語を読める文字に戻す", () => {
    assert.equal(readableUrl(`${O}/job/%E9%95%B7%E5%B2%A1/?q=%E6%97%A5#%E6%9C%AC`), `${O}/job/長岡/?q=日#本`);
  });

  test("ASCII の %XX は区切りや意味が変わって見えないよう戻さない", () => {
    assert.equal(readableUrl(`${O}/a%2Fb%3Fc%23d%20e%25f%2E%41`), `${O}/a%2Fb%3Fc%23d%20e%25f%2E%41`);
  });

  test("小文字の 16 進も戻し、戻さない字は大文字の %XX で出す（読めない並びは入力のまま）", () => {
    assert.equal(readableUrl(`${O}/%e6%97%a5%2f`), `${O}/日%2F`);
    assert.equal(readableUrl(`${O}/%e9%95`), `${O}/%e9%95`);
  });

  test("UTF-8 として読めない並びはその並びごと残し、ほかの並びは戻す", () => {
    assert.equal(readableUrl(`${O}/%E9%95/%E6%97%A5`), `${O}/%E9%95/日`);
    assert.equal(readableUrl(`${O}/%FF%E6%97%A5`), `${O}/%FF%E6%97%A5`);
  });

  test("見えない・見分けにくい文字は %XX のまま出す（先頭の BOM・双方向の制御文字・ゼロ幅・U+3000・ハングルのフィラー・点字の空白）", () => {
    for (const hidden of ["%EF%BB%BF", "%E2%80%AE", "%E2%81%A6", "%E2%80%8B", "%E3%80%80", "%E3%85%A4", "%E2%A0%80", "%EF%B8%8F"]) {
      assert.equal(readableUrl(`${O}/${hidden}%E6%97%A5`), `${O}/${hidden}日`, hidden);
    }
  });

  test("href に生のまま入った双方向の制御文字やゼロ幅も %XX で出す", () => {
    assert.equal(readableUrl(`${O}/a\u202eb\u200bc`), `${O}/a%E2%80%AEb%E2%80%8Bc`);
  });

  test("結合文字は、文字のまま出した結合文字でない非 ASCII の字の直後の 1 つだけ戻す", () => {
    assert.equal(readableUrl(`${O}/%E3%81%8B%E3%82%99`), `${O}/\u304b\u3099`, "NFD の濁点");
    assert.equal(readableUrl(`${O}/%E3%81%8B%E3%82%99%E3%82%99`), `${O}/\u304b\u3099%E3%82%99`, "連なりの 2 つ目");
    assert.equal(readableUrl(`${O}/%2F%CC%B8`), `${O}/%2F%CC%B8`, "%XX で出した ASCII の後");
    assert.equal(readableUrl(`${O}/cafe%CC%81`), `${O}/cafe%CC%81`, "並びの先頭");
    assert.equal(readableUrl(`${O}/%E6%97%A5%E2%80%8B%CC%81`), `${O}/日%E2%80%8B%CC%81`, "%XX で出した見えない文字の後");
    assert.equal(readableUrl(`${O}/%E0%A4%95%E0%A4%BF%CC%81`), `${O}/\u0915\u093f%CC%81`, "幅を取る結合文字（Mc）の後");
  });

  test("ポート付き・IPv6 のホストでも origin は直列化した形（大文字のスキームとホストは小文字）のまま、後ろだけを戻し、空文字は空文字のまま", () => {
    assert.equal(readableUrl("https://www.example.com:8443/%E6%97%A5"), "https://www.example.com:8443/日");
    assert.equal(readableUrl("http://[::1]:8080/%E6%97%A5"), "http://[::1]:8080/日");
    assert.equal(readableUrl("HTTPS://WWW.EXAMPLE.COM/%E6%97%A5"), "https://www.example.com/日");
    assert.equal(readableUrl(""), "");
  });

  test("ホストの xn-- は Unicode に戻さず、ws(s) の URL も戻す", () => {
    assert.equal(readableUrl("https://xn--wgv71a119e.jp/%E6%97%A5"), "https://xn--wgv71a119e.jp/日");
    assert.equal(readableUrl("wss://www.example.com/%E6%97%A5"), "wss://www.example.com/日");
  });

  test("ユーザー情報のある URL・読めない文字列・ほかのスキームは戻さず、見えない文字と規則に当たる結合文字だけ %XX にする", () => {
    assert.equal(readableUrl("https://u:p@www.example.com/%E6%97%A5"), "https://u:p@www.example.com/%E6%97%A5");
    assert.equal(readableUrl("javascript:alert(1)"), "javascript:alert(1)");
    assert.equal(readableUrl("not a url \u202e/\u0001\u007f"), "not a url %E2%80%AE/%01%7F");
    assert.equal(readableUrl("cafe\u0301 \u304b\u200b\u0301 \u304b\u3099\u3099 \u0915\u093f\u0301"), "cafe%CC%81 \u304b%E2%80%8B%CC%81 \u304b\u3099%E3%82%99 \u0915\u093f%CC%81");
    assert.equal(readableUrl("a\ud800b"), "a%EF%BF%BDb", "孤立したサロゲート");
  });
});
