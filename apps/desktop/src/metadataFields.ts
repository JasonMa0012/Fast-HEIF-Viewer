// WIC enumerates JPEG's /app1/ifd as /app1/{ushort=0}, TIFF and HEIF as /ifd.
// Preserve the directory as well as the number: GPS and Interop both start at 1.
function fieldId(path: string) {
  const key = path
    .replace(/^\/app1\/\{ushort=0\}\//, '/ifd/')
    .replace(/^\/app1\//, '/')
    .replace(/^\/ifd\/(?:\{ushort=34665\}|exif)\//, '/exif/')
    .replace(/^\/ifd\/(?:\{ushort=34853\}|gps)\//, '/gps/')
    .replace(/^\/exif\/(?:\{ushort=40965\}|interop)\//, '/interop/')
  const tag = /^\/(ifd|exif|gps|interop)\/\{ushort=(\d+)\}$/.exec(key)
  if (tag) return tag[1].toUpperCase() + '.' + tag[2]
  if (key.startsWith('/xmp/')) return 'XMP.' + key.slice(5)
  return key
}

export function metadataValues(raw: Record<string, string>) {
  const values: Record<string, string> = {}
  const lists = new Map<string, Map<number, string>>()
  for (const [path, value] of Object.entries(raw)) {
    const id = fieldId(path)
    // WIC exposes RDF Alt, Bag and Seq values as child nodes. Keep additional
    // language alternatives visible and preserve array order beyond item 9.
    const entry = /^(XMP\.[^/]+)\/\{ulong=(\d+)\}$/.exec(id)
    if (entry) {
      const items = lists.get(entry[1]) ?? new Map<number, string>()
      items.set(Number(entry[2]), value)
      lists.set(entry[1], items)
    } else {
      values[id.replace(/^(XMP\.[^/]+)\/x-default$/, '$1')] = value
    }
  }
  for (const [id, items] of lists) {
    values[id] = [...items]
      .sort(([a], [b]) => a - b)
      .map(([, value]) => value)
      .join(', ')
  }
  return values
}

// A coordinate always comes from one source. Never pair half an XMP fix
// with the other half of an EXIF fix.
function degrees(raw: string, axis: 'NS' | 'EW', ref?: string) {
  const text = raw.trim().toUpperCase()
  const direction = ref === undefined ? text.match(/[NSEW]$/)?.[0] : ref.trim().toUpperCase()
  const value = direction && ref === undefined ? text.slice(0, -1).trim() : text
  const parts = value.split(/\s*,\s*/)
  if (ref !== undefined && (parts.length !== 3 || !direction)) return NaN
  if (!direction && parts.length !== 1) return NaN
  if (direction && (direction.length !== 1 || !axis.includes(direction))) return NaN
  if (parts.length > 3 || parts.some((v) => !/^[+-]?\d+(?:\.\d+)?(?:E[+-]?\d+)?$/.test(v))) return NaN
  const [d, m = 0, s = 0] = parts.map(Number)
  if (direction && d < 0) return NaN
  if (parts.length > 1 && !Number.isInteger(d)) return NaN
  if (m < 0 || m >= 60 || s < 0 || s >= 60) return NaN
  return (d + m / 60 + s / 3600) * (direction === axis[1] ? -1 : 1)
}

export type Coordinates = { lat: number; lon: number }
export function photoGps(fields: Record<string, string>, sidecar?: string[] | null): Coordinates | undefined {
  function pair(lat: number, lon: number) {
    if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) return { lat, lon }
  }
  function xmp(lat?: string, lon?: string) {
    if (lat && lon) return pair(degrees(lat, 'NS'), degrees(lon, 'EW'))
  }
  return (
    xmp(sidecar?.[0], sidecar?.[1]) ??
    pair(
      degrees(fields['GPS.2'] ?? '', 'NS', fields['GPS.1'] ?? ''),
      degrees(fields['GPS.4'] ?? '', 'EW', fields['GPS.3'] ?? ''),
    ) ??
    xmp(fields['XMP.exif:GPSLatitude'], fields['XMP.exif:GPSLongitude'])
  )
}

export function gpsText({ lat, lon }: Coordinates) {
  return lat.toFixed(6) + ', ' + lon.toFixed(6)
}

// The HEIF extension is optional. If WIC could not build a summary, use the
// primary image's raw EXIF fields returned by the focused-photo request.
export function captureSummary(
  details?: { date: string; exposure: string; aperture: string; iso: string },
  fields?: Record<string, string>,
) {
  const seconds = Number(fields?.['EXIF.33434'])
  const reciprocal = 1 / seconds
  const shutter =
    seconds > 0 && Number.isFinite(seconds)
      ? seconds <= 0.5 && Math.abs(reciprocal - Math.round(reciprocal)) < 0.02
        ? '1/' + Math.round(reciprocal) + ' s'
        : Number(seconds.toPrecision(4)) + ' s'
      : ''
  const aperture = Number(fields?.['EXIF.33437'])
  const iso = Number(fields?.['EXIF.34855'])
  return {
    date: details?.date || fields?.['EXIF.36867']?.replace(/^(\d{4}):(\d\d):/, '$1-$2-'),
    exposure: details?.exposure || shutter,
    aperture:
      details?.aperture ||
      (aperture > 0 && Number.isFinite(aperture) ? 'f/' + Number(aperture.toPrecision(3)) : ''),
    iso: details?.iso || (iso > 0 && Number.isInteger(iso) ? String(iso) : ''),
  }
}

export function exposureText(details?: { exposure: string; aperture: string; iso: string }) {
  if (!details) return ''
  const { exposure, aperture, iso } = details
  return [exposure, aperture, iso && 'ISO ' + iso].filter(Boolean).join(' · ')
}

const common = {
  camera: '相机',
  lens: '镜头',
  focal: '焦距',
  date: '拍摄时间',
  gps: 'GPS',
  settings: '曝光',
  size: '尺寸',
  bytes: '大小',
  backend: '解码',
  color: '色彩',
}
export const defaultFields = Object.keys(common)
const separate = { exposure: '快门', aperture: '光圈', iso: 'ISO' }
const withCaptions = ['title', 'description', ...defaultFields]
const separateExposure = withCaptions.flatMap((id) =>
  id === 'gps' ? [] : id === 'settings' ? Object.keys(separate) : [id],
)
// Older versions persisted even the untouched defaults on first launch.
export function upgradeFields(ids: string[]) {
  return [withCaptions, separateExposure].some(
    (defaults) => ids.length === defaults.length && ids.every((id, i) => id === defaults[i]),
  )
    ? defaultFields
    : ids
}
const summary = {
  常用: { title: '标题', description: '说明', ...common, ...separate },
  文件属性: { folder: '文件夹', format: '文件格式', created: '创建时间', modified: '修改时间' },
  评分与色标: { rating: '星级', label: '色标' },
}

// Standard names are also searchable, independent of the UI language. Make
// these available for selection even when the current photo lacks the tag.
type Tag = [id: string, name: string, zh: string]
const tags: Record<string, Tag[]> = {
  相机: [
    ['IFD.271', 'Make', '相机厂商'],
    ['IFD.272', 'Model', '相机型号'],
    ['EXIF.42032', 'CameraOwnerName', '相机所有者'],
    ['EXIF.42033', 'BodySerialNumber', '机身序列号'],
    ['IFD.305', 'Software', '软件或固件'],
    ['EXIF.41495', 'SensingMethod', '感光方式'],
    ['EXIF.41486', 'FocalPlaneXResolution', '焦平面水平分辨率'],
    ['EXIF.41487', 'FocalPlaneYResolution', '焦平面垂直分辨率'],
    ['EXIF.41488', 'FocalPlaneResolutionUnit', '焦平面分辨率单位'],
    ['EXIF.41728', 'FileSource', '文件来源'],
    ['EXIF.41730', 'CFAPattern', '滤色阵列'],
    ['EXIF.37500', 'MakerNote', '厂商数据'],
  ],
  镜头: [
    ['EXIF.42035', 'LensMake', '镜头厂商'],
    ['EXIF.42036', 'LensModel', '镜头型号'],
    ['EXIF.42034', 'LensSpecification', '镜头规格'],
    ['EXIF.42037', 'LensSerialNumber', '镜头序列号'],
    ['EXIF.37386', 'FocalLength', '实际焦距 (mm)'],
    ['EXIF.41989', 'FocalLengthIn35mmFilm', '35 mm 等效焦距'],
    ['EXIF.37381', 'MaxApertureValue', '最大光圈 (APEX)'],
    ['EXIF.41988', 'DigitalZoomRatio', '数码变焦倍率'],
    ['EXIF.37382', 'SubjectDistance', '主体距离 (m)'],
    ['EXIF.41996', 'SubjectDistanceRange', '主体距离范围'],
    ['EXIF.37396', 'SubjectArea', '主体区域'],
    ['EXIF.41492', 'SubjectLocation', '主体位置'],
  ],
  拍摄参数: [
    ['EXIF.33434', 'ExposureTime', '曝光时间 (s)'],
    ['EXIF.33437', 'FNumber', '光圈值'],
    ['EXIF.34850', 'ExposureProgram', '曝光程序'],
    ['EXIF.41986', 'ExposureMode', '曝光模式'],
    ['EXIF.37380', 'ExposureBiasValue', '曝光补偿 (EV)'],
    ['EXIF.37383', 'MeteringMode', '测光模式'],
    ['EXIF.37385', 'Flash', '闪光灯'],
    ['EXIF.41483', 'FlashEnergy', '闪光能量'],
    ['EXIF.37377', 'ShutterSpeedValue', '快门速度 (APEX)'],
    ['EXIF.37378', 'ApertureValue', '光圈 (APEX)'],
    ['EXIF.37379', 'BrightnessValue', '亮度 (APEX)'],
    ['EXIF.34855', 'PhotographicSensitivity', '感光度 (ISO)'],
    ['EXIF.34864', 'SensitivityType', '感光度类型'],
    ['EXIF.34865', 'StandardOutputSensitivity', '标准输出感光度'],
    ['EXIF.34866', 'RecommendedExposureIndex', '推荐曝光指数'],
    ['EXIF.34867', 'ISOSpeed', 'ISO 速度'],
    ['EXIF.34868', 'ISOSpeedLatitudeyyy', 'ISO 速度宽容度 yyy'],
    ['EXIF.34869', 'ISOSpeedLatitudezzz', 'ISO 速度宽容度 zzz'],
    ['EXIF.41493', 'ExposureIndex', '曝光指数'],
    ['EXIF.41990', 'SceneCaptureType', '场景拍摄类型'],
    ['EXIF.41729', 'SceneType', '场景类型'],
    ['EXIF.42080', 'CompositeImage', '合成图像'],
    ['EXIF.42081', 'SourceImageNumberOfCompositeImage', '合成源图像数量'],
    ['EXIF.42082', 'SourceExposureTimesOfCompositeImage', '合成源曝光时间'],
  ],
  色彩: [
    ['EXIF.41987', 'WhiteBalance', '白平衡'],
    ['EXIF.37384', 'LightSource', '光源'],
    ['EXIF.40961', 'ColorSpace', '色彩空间'],
    ['EXIF.41985', 'CustomRendered', '自定义处理'],
    ['EXIF.41991', 'GainControl', '增益控制'],
    ['EXIF.41992', 'Contrast', '对比度'],
    ['EXIF.41993', 'Saturation', '饱和度'],
    ['EXIF.41994', 'Sharpness', '锐度'],
    ['EXIF.42240', 'Gamma', '伽马'],
    ['IFD.262', 'PhotometricInterpretation', '像素颜色模型'],
    ['IFD.301', 'TransferFunction', '传递函数'],
    ['IFD.318', 'WhitePoint', '白点'],
    ['IFD.319', 'PrimaryChromaticities', '原色色度'],
    ['IFD.529', 'YCbCrCoefficients', 'YCbCr 系数'],
    ['IFD.530', 'YCbCrSubSampling', 'YCbCr 子采样'],
    ['IFD.531', 'YCbCrPositioning', 'YCbCr 定位'],
    ['IFD.532', 'ReferenceBlackWhite', '参考黑白点'],
    ['IFD.34675', 'ICCProfile', 'ICC 配置文件'],
  ],
  日期与时间: [
    ['EXIF.36867', 'DateTimeOriginal', '原始拍摄时间'],
    ['EXIF.36868', 'DateTimeDigitized', '数字化时间'],
    ['IFD.306', 'DateTime', 'EXIF 修改时间'],
    ['EXIF.36881', 'OffsetTimeOriginal', '拍摄时区'],
    ['EXIF.36882', 'OffsetTimeDigitized', '数字化时区'],
    ['EXIF.36880', 'OffsetTime', '修改时区'],
    ['EXIF.37521', 'SubSecTimeOriginal', '拍摄时间小数秒'],
    ['EXIF.37522', 'SubSecTimeDigitized', '数字化时间小数秒'],
    ['EXIF.37520', 'SubSecTime', '修改时间小数秒'],
  ],
  GPS: [
    ['GPS.1', 'GPSLatitudeRef', '南北纬'],
    ['GPS.2', 'GPSLatitude', '纬度'],
    ['GPS.3', 'GPSLongitudeRef', '东西经'],
    ['GPS.4', 'GPSLongitude', '经度'],
    ['GPS.5', 'GPSAltitudeRef', '海拔基准'],
    ['GPS.6', 'GPSAltitude', '海拔 (m)'],
    ['GPS.7', 'GPSTimeStamp', 'UTC 时间'],
    ['GPS.29', 'GPSDateStamp', 'UTC 日期'],
    ['GPS.8', 'GPSSatellites', '卫星'],
    ['GPS.9', 'GPSStatus', '定位状态'],
    ['GPS.10', 'GPSMeasureMode', '测量模式'],
    ['GPS.11', 'GPSDOP', '精度因子'],
    ['GPS.12', 'GPSSpeedRef', '速度单位'],
    ['GPS.13', 'GPSSpeed', '速度'],
    ['GPS.14', 'GPSTrackRef', '轨迹方向基准'],
    ['GPS.15', 'GPSTrack', '轨迹方向'],
    ['GPS.16', 'GPSImgDirectionRef', '拍摄方向基准'],
    ['GPS.17', 'GPSImgDirection', '拍摄方向'],
    ['GPS.18', 'GPSMapDatum', '地图基准'],
    ['GPS.19', 'GPSDestLatitudeRef', '目的地南北纬'],
    ['GPS.20', 'GPSDestLatitude', '目的地纬度'],
    ['GPS.21', 'GPSDestLongitudeRef', '目的地东西经'],
    ['GPS.22', 'GPSDestLongitude', '目的地经度'],
    ['GPS.23', 'GPSDestBearingRef', '目的地方位基准'],
    ['GPS.24', 'GPSDestBearing', '目的地方位'],
    ['GPS.25', 'GPSDestDistanceRef', '目的地距离单位'],
    ['GPS.26', 'GPSDestDistance', '目的地距离'],
    ['GPS.27', 'GPSProcessingMethod', '处理方法'],
    ['GPS.28', 'GPSAreaInformation', '区域信息'],
    ['GPS.30', 'GPSDifferential', '差分校正'],
    ['GPS.31', 'GPSHPositioningError', '水平定位误差 (m)'],
    ['GPS.0', 'GPSVersionID', 'GPS 版本'],
  ],
  拍摄环境: [
    ['EXIF.37888', 'Temperature', '温度 (°C)'],
    ['EXIF.37889', 'Humidity', '湿度 (%)'],
    ['EXIF.37890', 'Pressure', '气压 (hPa)'],
    ['EXIF.37891', 'WaterDepth', '水深 (m)'],
    ['EXIF.37892', 'Acceleration', '加速度'],
    ['EXIF.37893', 'CameraElevationAngle', '相机仰角'],
  ],
  版权与作者: [
    ['IFD.315', 'Artist', '作者'],
    ['IFD.33432', 'Copyright', '版权'],
    ['IFD.270', 'ImageDescription', '图像描述'],
    ['EXIF.37510', 'UserComment', '用户注释'],
    ['EXIF.42016', 'ImageUniqueID', '图像唯一标识'],
    ['IFD.40091', 'XPTitle', 'Windows 标题'],
    ['IFD.40092', 'XPComment', 'Windows 注释'],
    ['IFD.40093', 'XPAuthor', 'Windows 作者'],
    ['IFD.40094', 'XPKeywords', 'Windows 关键字'],
    ['IFD.40095', 'XPSubject', 'Windows 主题'],
    ['IFD.18246', 'Rating', 'EXIF 星级'],
    ['IFD.18249', 'RatingPercent', 'EXIF 评分百分比'],
  ],
  图像属性: [
    ['IFD.274', 'Orientation', '图像方向'],
    ['IFD.256', 'ImageWidth', '图像宽度'],
    ['IFD.257', 'ImageLength', '图像高度'],
    ['EXIF.40962', 'PixelXDimension', '像素宽度'],
    ['EXIF.40963', 'PixelYDimension', '像素高度'],
    ['IFD.258', 'BitsPerSample', '每通道位深'],
    ['IFD.259', 'Compression', '压缩方式'],
    ['IFD.277', 'SamplesPerPixel', '每像素采样数'],
    ['IFD.282', 'XResolution', '水平分辨率'],
    ['IFD.283', 'YResolution', '垂直分辨率'],
    ['IFD.296', 'ResolutionUnit', '分辨率单位'],
    ['IFD.284', 'PlanarConfiguration', '平面配置'],
    ['IFD.273', 'StripOffsets', '条带偏移量'],
    ['IFD.278', 'RowsPerStrip', '每条带行数'],
    ['IFD.279', 'StripByteCounts', '条带字节数'],
    ['IFD.513', 'JPEGInterchangeFormat', 'JPEG 缩略图位置'],
    ['IFD.514', 'JPEGInterchangeFormatLength', 'JPEG 缩略图长度'],
    ['EXIF.36864', 'ExifVersion', 'EXIF 版本'],
    ['EXIF.40960', 'FlashpixVersion', 'Flashpix 版本'],
    ['EXIF.37121', 'ComponentsConfiguration', '分量配置'],
    ['EXIF.37122', 'CompressedBitsPerPixel', '压缩后每像素位数'],
    ['EXIF.40964', 'RelatedSoundFile', '相关音频文件'],
    ['EXIF.34852', 'SpectralSensitivity', '光谱灵敏度'],
    ['EXIF.34856', 'OECF', '光电转换函数'],
    ['EXIF.41484', 'SpatialFrequencyResponse', '空间频率响应'],
    ['EXIF.41995', 'DeviceSettingDescription', '设备设置描述'],
    ['INTEROP.1', 'InteroperabilityIndex', '互操作性标识'],
    ['INTEROP.2', 'InteroperabilityVersion', '互操作性版本'],
    ['INTEROP.4096', 'RelatedImageFileFormat', '关联图像格式'],
    ['INTEROP.4097', 'RelatedImageWidth', '关联图像宽度'],
    ['INTEROP.4098', 'RelatedImageLength', '关联图像高度'],
    ['/heifProps/Orientation', 'HEIF Orientation', 'HEIF 图像方向'],
  ],
  '内嵌 XMP': [
    ['XMP.xmp:Rating', 'xmp:Rating', '星级'],
    ['XMP.xmp:Label', 'xmp:Label', '色标'],
    ['XMP.xmp:CreatorTool', 'xmp:CreatorTool', '创建工具'],
    ['XMP.xmp:CreateDate', 'xmp:CreateDate', '创建时间'],
    ['XMP.xmp:ModifyDate', 'xmp:ModifyDate', '修改时间'],
    ['XMP.xmp:MetadataDate', 'xmp:MetadataDate', '元数据修改时间'],
    ['XMP.dc:title', 'dc:title', '标题'],
    ['XMP.dc:creator', 'dc:creator', '作者'],
    ['XMP.dc:description', 'dc:description', '描述'],
    ['XMP.dc:subject', 'dc:subject', '关键字'],
    ['XMP.dc:rights', 'dc:rights', '版权'],
    ['XMP.photoshop:Headline', 'photoshop:Headline', '新闻标题'],
    ['XMP.photoshop:City', 'photoshop:City', '城市'],
    ['XMP.photoshop:Country', 'photoshop:Country', '国家'],
    ['XMP.photoshop:State', 'photoshop:State', '省份'],
    ['XMP.photoshop:Credit', 'photoshop:Credit', '提供者'],
    ['XMP.photoshop:Source', 'photoshop:Source', '来源'],
  ],
}

const known = new Set(
  Object.values(tags)
    .flat()
    .map(([id]) => id),
)
const summaryIds = new Set(Object.values(summary).flatMap((group) => Object.keys(group)))
export function needsDetails(id: string) {
  return id === 'gps' || id === 'created' || id === 'modified' || !summaryIds.has(id)
}

export type MetadataField = { id: string; label: string; name: string }
export function metadataGroups(ids: string[], chinese: boolean, caption: (key: string) => string) {
  const groups = new Map<string, MetadataField[]>()
  for (const [group, items] of Object.entries(summary))
    groups.set(
      group,
      Object.entries(items).map(([id, text]) => ({ id, label: caption(text), name: id })),
    )
  for (const [group, items] of Object.entries(tags))
    groups.set(
      group,
      items.map(([id, name, zh]) => ({ id, label: chinese ? zh : name, name })),
    )
  // Keep unfamiliar tags selectable by their original path, including when
  // their value is absent in the next file and the user wants to deselect one.
  for (const id of new Set(ids)) {
    if (known.has(id) || summaryIds.has(id)) continue
    const group = id.startsWith('XMP.') ? '内嵌 XMP' : id.startsWith('GPS.') ? 'GPS' : '其他元数据'
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group)!.push({ id, label: id, name: id })
  }
  return Array.from(groups, ([group, items]) => ({ group, name: caption(group), items }))
}
