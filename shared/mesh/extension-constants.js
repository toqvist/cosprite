export const DRACO_EXT = 'KHR_draco_mesh_compression';
export const KTX2_EXT = 'KHR_texture_basisu';

export const DRACO_MISSING_MESSAGE =
  'Draco geometry (KHR_draco_mesh_compression) needs a Draco decoder, but none is available. ' +
  'Install the optional draco3d package (npm install draco3d) or pass a decoder as options.dracoDecoder.';

export function ktx2MissingMessage(detail = '') {
  const lead = detail ? `${detail} ` : '';
  return `${lead}KTX2 texture decoding (KHR_texture_basisu) needs a Basis Universal transcoder, but none is available. ` +
    'Provide a transcoder as options.ktx2Decoder, or convert the texture to PNG/JPEG.';
}
