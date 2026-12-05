/**
 * Decodificação de imagens do usuário em pixels RGBA, compatível com Web Worker.
 *
 * No Worker (e em navegadores modernos) usa `createImageBitmap` + `OffscreenCanvas`. Sem eles, cai no caminho
 * antigo do imprime-ai-ui (`<img>` + `<canvas>` do DOM). O tamanho final segue a mesma regra do código legado:
 * reduz para caber em `maxDim` (nunca amplia) e nunca fica abaixo de `minSize`.
 */

export interface RasterizeImageOptions {
  /** Maior lado após a redução (px). */
  maxDim: number;
  /** Tamanho usado quando a imagem não informa largura/altura (legado: 64 no image-trace, 8 no lithophane). */
  fallbackSize: number;
  /** Menor lado permitido (px). Padrão: 8. */
  minSize?: number;
  /** Cor de fundo pintada antes da imagem (ex.: '#ffffff' para achatar transparência). */
  background?: string;
  /** Mensagens de erro (mantêm o texto de cada ferramenta). */
  messages?: {
    decode?: string;
    context?: string;
    unavailable?: string;
  };
}

export interface RasterImage {
  width: number;
  height: number;
  /** Pixels RGBA (linha 0 = topo da imagem). */
  rgba: Uint8ClampedArray;
}

type Drawable = CanvasImageSource & { width: number; height: number };
type Context2D = {
  imageSmoothingQuality: ImageSmoothingQuality;
  fillStyle: string | CanvasGradient | CanvasPattern;
  fillRect(x: number, y: number, w: number, h: number): void;
  drawImage(image: CanvasImageSource, dx: number, dy: number, dw: number, dh: number): void;
  getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
};

function targetSize(source: { width: number; height: number }, options: RasterizeImageOptions) {
  const min = options.minSize ?? 8;
  const scale = Math.min(1, options.maxDim / Math.max(source.width || 1, source.height || 1));
  return {
    scale,
    width: Math.max(min, Math.round((source.width || options.fallbackSize) * scale)),
    height: Math.max(min, Math.round((source.height || options.fallbackSize) * scale)),
  };
}

function paint(
  ctx: Context2D | null,
  image: Drawable,
  width: number,
  height: number,
  options: RasterizeImageOptions,
  smoothing?: ImageSmoothingQuality,
) {
  if (!ctx) throw new Error(options.messages?.context ?? 'Contexto 2D indisponível para processar a imagem.');
  if (smoothing) ctx.imageSmoothingQuality = smoothing;
  if (options.background) {
    ctx.fillStyle = options.background;
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(image, 0, 0, width, height);
  return ctx.getImageData(0, 0, width, height).data;
}

async function rasterizeWithBitmap(blob: Blob, options: RasterizeImageOptions): Promise<RasterImage> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    throw new Error(options.messages?.decode ?? 'Não foi possível ler a imagem enviada.');
  }
  try {
    const { width, height, scale } = targetSize(bitmap, options);
    const canvas = new OffscreenCanvas(width, height);
    // Paridade com o <img> do caminho legado (medido no Chrome): até 2× de redução o resultado é idêntico com
    // 'low' (bilinear). Acima disso o Chrome usa mipmaps no <img> e não no ImageBitmap; 'medium' é o mais
    // próximo (< 0,7% das células da borda do contorno mudam; luminância média Δ ~0,1%).
    const smoothing: ImageSmoothingQuality = scale >= 0.5 ? 'low' : 'medium';
    const rgba = paint(canvas.getContext('2d') as Context2D | null, bitmap, width, height, options, smoothing);
    return { width, height, rgba };
  } finally {
    bitmap.close();
  }
}

async function rasterizeWithDom(blob: Blob, options: RasterizeImageOptions): Promise<RasterImage> {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(options.messages?.decode ?? 'Não foi possível ler a imagem enviada.'));
      el.src = url;
    });
    const { width, height } = targetSize(img, options);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const rgba = paint(canvas.getContext('2d'), img, width, height, options);
    return { width, height, rgba };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Decodifica e reduz uma imagem (PNG/JPG/WebP...) para RGBA. Funciona em Web Worker. */
export async function rasterizeImageBlob(blob: Blob, options: RasterizeImageOptions): Promise<RasterImage> {
  if (typeof createImageBitmap === 'function' && typeof OffscreenCanvas !== 'undefined') {
    return await rasterizeWithBitmap(blob, options);
  }
  if (typeof document !== 'undefined' && typeof Image !== 'undefined') {
    return await rasterizeWithDom(blob, options);
  }
  throw new Error(options.messages?.unavailable ?? 'Decodificação de imagem indisponível neste ambiente.');
}
