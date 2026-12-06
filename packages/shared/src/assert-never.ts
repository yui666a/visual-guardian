/** 判別共用体の枝を全て扱ったことを型で確かめる。ここに来るのは、型と食い違う値が紛れ込んだときだけ。 */
export function assertNever(value: never): never {
  throw new Error(`想定していない値です: ${JSON.stringify(value)}`);
}
