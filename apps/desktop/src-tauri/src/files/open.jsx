// ExtendScript, executed in Photoshop via DoJavaScript. No global preference changes.
(function (path, cameraRaw) {
  try {
    // ExtendScript decodes percent escapes even for native Windows paths.
    var file = new File(path.replace(/%/g, '%25'))
    if (!file.exists) return '文件不存在 · ' + path
    app.bringToFront()
    if (!cameraRaw && !/\.hif$/i.test(path)) {
      app.open(file)
    } else {
      // Photoshop recognizes the HEIF bitstream but may ignore the Canon .HIF suffix.
      var id = stringIDToTypeID
      var d = new ActionDescriptor()
      d.putPath(id('null'), file)
      d.putObject(id('as'), id(cameraRaw ? 'Adobe Camera Raw' : 'HEIFFormat'), new ActionDescriptor())
      d.putBoolean(id('overrideOpen'), true)
      executeAction(id('open'), d, DialogModes.ALL)
    }
    return 'ok'
  } catch (e) {
    if ((e.number & 65535) === 8007) return 'cancelled'
    return '无法打开 ' + path + ' · ' + e.message
  }
})
