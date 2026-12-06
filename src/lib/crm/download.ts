/**
 * 文字列をファイルとして保存する（ブラウザ専用。Blob と a[download]）。
 * 書き出す中身を作る toCsv.ts はブラウザに依存しないので、保存だけをここに分ける。
 */
export function downloadTextFile(fileName: string, text: string, mime = 'text/csv;charset=utf-8'): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }))
  try {
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    a.style.display = 'none'
    document.body.appendChild(a)
    a.click()
    a.remove()
  } finally {
    // 保存の開始を待ってから解放する
    setTimeout(() => URL.revokeObjectURL(url), 0)
  }
}
