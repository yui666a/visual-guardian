/** 戻すと見えない・見分けにくい文字（双方向の制御文字、ゼロ幅、空白、ハングルのフィラー、異体字セレクタ、点字の空白など） */
const HIDDEN = /[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/u;
/** 前の字に重なって描かれる結合文字。`\p{Mc}` は重ねずに幅を取るので含めない */
const MARK = /[\p{Mn}\p{Me}]/u;
const SPACING_MARK = /\p{Mc}/u;
const CONTROL = /\p{Cc}/u;
const RUN = /(?:%[0-9A-Fa-f]{2})+/g;
const SCHEMES: ReadonlySet<string> = new Set(["http:", "https:", "ws:", "wss:"]);
// ignoreBOM を付けないと、並びの先頭の U+FEFF が黙って落ち、HIDDEN の判定に届かない
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

/** 孤立したサロゲートは TextEncoder が U+FFFD にするので `%EF%BF%BD` になる */
const percent = (ch: string): string => Array.from(encoder.encode(ch), (b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join("");

/**
 * 文字ごとに、文字のまま出すか `%XX` で出すかを決める。結合文字を文字のまま出すのは、1 つ前に出したものが
 * 文字のまま出した、結合文字でない非 ASCII の字のときだけ（`%XX` の 16 進の字や ASCII に重ねて字を変えさせず、連なりで行の外へはみ出させない）。
 * rawAscii は、ASCII（制御文字を除く）を文字のまま出すか
 */
function emit(text: string, rawAscii: boolean): string {
  let out = "";
  let canMark = false;
  for (const ch of text) {
    const ascii = ch.codePointAt(0)! < 0x80;
    const mark = MARK.test(ch);
    const literal: boolean = ascii ? rawAscii && !CONTROL.test(ch) : !HIDDEN.test(ch) && (!mark || canMark);
    out += literal ? ch : percent(ch);
    canMark = literal && !ascii && !mark && !SPACING_MARK.test(ch);
  }
  return out;
}

const decodeRun = (run: string): string => {
  const bytes = Uint8Array.from(run.slice(1).split("%"), (h) => Number.parseInt(h, 16));
  try {
    return emit(decoder.decode(bytes), false);
  } catch {
    return run;
  }
};

/**
 * 画面に出す URL の文字（リンクの href には使わない）。URL Standard 4.8 の URL rendering に沿い、
 * origin より後ろのパーセントエンコードを UTF-8 の文字に戻す。ホストの xn-- を 4.8.3 の勧めのように Unicode に戻さないのは、
 * 見た目の似た文字を検出せずに戻すと、通信の URL で第三者のホストを正規のドメインに見せかけられるため。
 * ユーザー情報のある URL・読めない文字列・ほかのスキームは戻さず、見えない文字だけを `%XX` にする
 */
export function readableUrl(url: string): string {
  const u = URL.parse(url);
  if (u === null || !SCHEMES.has(u.protocol) || u.username !== "" || u.password !== "") return emit(url, true);
  // 元の文字列でなく href を使うのは、生のまま入った非 ASCII（双方向の制御文字を含む）も %XX にしてから判定するため
  return u.origin + u.href.slice(u.origin.length).replace(RUN, decodeRun);
}
