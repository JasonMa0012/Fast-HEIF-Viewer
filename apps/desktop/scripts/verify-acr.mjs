// Check the local editor integration without opening a Camera Raw dialog.
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { mkdtemp, stat, copyFile, writeFile } from 'node:fs/promises'
import { launch, recycleFixture, useChineseControls } from './cdp.mjs'
import { hif } from '../../../tests/fixtures.mjs'
const out = fileURLToPath(new URL('../../../out/', import.meta.url))
const dir = await mkdtemp(path.join(tmpdir(), 'fhv-files-'))
const photo = path.join(dir, '相册 IMG_01.HIF')
let app
try {
  if (process.env.FHV_TEST_HIF) await copyFile(process.env.FHV_TEST_HIF, photo)
  else await writeFile(photo, hif())
  app = await launch(path.join(out, 'FastHeifViewer/FastHeifViewer.exe'), [photo])
  await useChineseControls(app)
  async function click(selector, button = 'left') {
    const point = await app.until(() =>
      app.evaluate(`(()=>{
        const node=document.querySelector(${JSON.stringify(selector)})
        if(!node)return null
        node.scrollIntoView({block:'nearest'})
        const {left,top,width,height}=node.getBoundingClientRect()
        const x=left+width/2,y=top+height/2
        return node.contains(document.elementFromPoint(x,y)) ? {x,y} : null
      })()`),
    )
    for (const type of ['mousePressed', 'mouseReleased'])
      await app.command('Input.dispatchMouseEvent', {
        ...point,
        type,
        button,
        clickCount: 1,
        buttons: type === 'mouseReleased' ? 0 : button === 'left' ? 1 : 2,
      })
  }
  await click('.tile:has(canvas)', 'right')
  await click('.popup [title="运行"]')
  const editor = await app.until(() =>
    app.evaluate(`(()=>{
      const button=document.querySelector('.submenu button[title="HIFtoACR"]')
      return button && {file:button.dataset.exe,disabled:button.disabled,key:button.querySelector('kbd')?.innerText}
    })()`),
  )
  assert.equal(editor.disabled, false)
  assert.equal(editor.key, 'R')
  const { file } = editor
  assert.ok(file && path.isAbsolute(file), 'HIFtoACR menu must expose its executable path')
  assert.equal(path.basename(file).toLowerCase(), 'hiftoacr.exe')
  assert.ok((await stat(file)).isFile())
  const base = path.dirname(file)
  const convert = () =>
    execFileSync(
      path.join(base, 'runtime/python.exe'),
      ['-I', '-B', '-X', 'utf8', path.join(base, 'convert.py'), photo],
      { encoding: 'utf8', windowsHide: true, timeout: 120000 },
    ).trim()
  const output = convert()
  assert.equal(output, photo.replace(/\.HIF$/, '_ACR.jxl'))
  assert.equal(convert(), output) // real tool verifies lossless reuse
  console.log('Detected', file, 'and verified new JXL and pixel-checked reuse for an isolated HIF.')
} finally {
  try {
    await app?.close()
  } finally {
    await recycleFixture(dir)
  }
}
