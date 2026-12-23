/**
 * 名片分享海报生成器（Canvas 绘制，无第三方依赖）
 * 生成 750×1200 竖版分享图：白底、红章、姓名职位、联系方式与二维码。
 * 用途：业务员保存后直接发到微信聊天，效果类似小程序卡片，而非一串链接。
 */
import { company } from '../data/company';
import type { CardData } from './cardCodec';

const SEAL = '#B51D25';
const INK = '#1A1A1A';
const GRAY = '#8A8A8A';
const LINE = '#E6E1DA';
const PANEL = '#F6F8FA';
const PANEL_LINE = '#ECEFF2';

const FONT = '"PingFang SC", "Microsoft YaHei", sans-serif';

/** 加载图片（dataURL） */
function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

/** 文本自动换行，返回行数组 */
function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number
): string[] {
  const lines: string[] = [];
  let line = '';
  for (const ch of text) {
    if (ctx.measureText(line + ch).width > maxWidth) {
      lines.push(line);
      line = ch;
      if (lines.length >= maxLines) {
        lines[maxLines - 1] = lines[maxLines - 1].slice(0, -1) + '…';
        return lines;
      }
    } else {
      line += ch;
    }
  }
  if (line) lines.push(line);
  return lines.slice(0, maxLines);
}

function drawRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** Material 风格实心听筒，白底红圆上更接近参考名片 */
const PHONE_FILL =
  'M6.62 10.79c1.44 2.83 3.76 5.14 6.59 6.59l2.2-2.2c.27-.27.67-.36 1.02-.24 1.12.37 2.33.57 3.57.57.55 0 1 .45 1 1V20c0 .55-.45 1-1 1-9.39 0-17-7.61-17-17 0-.55.45-1 1-1h3.5c.55 0 1 .45 1 1 0 1.25.2 2.45.57 3.57.11.35.03.74-.25 1.02l-2.2 2.2z';

function drawPhoneIcon(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number) {
  ctx.fillStyle = SEAL;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();

  const scale = (r * 1.15) / 12;
  ctx.save();
  ctx.translate(cx - 12 * scale, cy - 12 * scale);
  ctx.scale(scale, scale);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill(new Path2D(PHONE_FILL));
  ctx.restore();
}

/** 微信图标：红色圆形 + 白色双气泡 */
function drawWechatIcon(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number) {
  ctx.fillStyle = SEAL;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#FFFFFF';
  ctx.beginPath();
  ctx.ellipse(cx - r * 0.16, cy - r * 0.12, r * 0.46, r * 0.36, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(cx - r * 0.42, cy + r * 0.08);
  ctx.lineTo(cx - r * 0.58, cy + r * 0.38);
  ctx.lineTo(cx - r * 0.18, cy + r * 0.18);
  ctx.closePath();
  ctx.fill();

  ctx.beginPath();
  ctx.ellipse(cx + r * 0.22, cy + r * 0.16, r * 0.36, r * 0.28, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(cx + r * 0.4, cy + r * 0.28);
  ctx.lineTo(cx + r * 0.56, cy + r * 0.5);
  ctx.lineTo(cx + r * 0.22, cy + r * 0.34);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = SEAL;
  ctx.beginPath();
  ctx.arc(cx - r * 0.3, cy - r * 0.14, r * 0.07, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx - r * 0.04, cy - r * 0.14, r * 0.07, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx + r * 0.12, cy + r * 0.14, r * 0.055, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx + r * 0.32, cy + r * 0.14, r * 0.055, 0, Math.PI * 2);
  ctx.fill();
}

function drawTitleBadge(ctx: CanvasRenderingContext2D, title: string, cx: number, cy: number) {
  ctx.font = `600 22px ${FONT}`;
  const text = title || '业务顾问';
  const textW = Math.min(ctx.measureText(text).width, 280);
  const padX = 16;
  const h = 34;
  const w = textW + padX * 2 + 14;
  const x = cx - w / 2;
  const y = cy - h / 2;
  ctx.fillStyle = SEAL;
  drawRoundRect(ctx, x, y, w, h, h / 2);
  ctx.fill();
  ctx.fillStyle = '#FFFFFF';
  ctx.beginPath();
  ctx.arc(x + 15, cy, 3, 0, Math.PI * 2);
  ctx.fill();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + 24, cy + 1, 280);
}

/**
 * 生成分享海报
 * @param card 名片数据
 * @param qrCanvas 二维码 canvas（由隐藏的 QRCodeCanvas 渲染）
 * @returns dataURL（PNG）
 */
export async function generatePoster(
  card: CardData,
  qrCanvas: HTMLCanvasElement | null
): Promise<string> {
  const W = 750;
  const H = 1200;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 不可用');

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, W, H);

  const logo = await loadImage(company.logo).catch(() => null);
  let brandX = 56;
  if (logo) {
    const logoH = 68;
    const logoW = logoH * (logo.width / logo.height);
    ctx.drawImage(logo, brandX, 40, logoW, logoH);
    brandX += logoW + 18;
  }
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = INK;
  ctx.font = `bold 34px ${FONT}`;
  ctx.fillText('中聚人力', brandX, 74);
  ctx.fillStyle = '#9A9A9A';
  ctx.font = `500 13px ${FONT}`;
  ctx.letterSpacing = '4px';
  ctx.fillText('ZHONGJU HR', brandX, 100);
  ctx.letterSpacing = '0px';

  const ruleY = 140;
  ctx.strokeStyle = LINE;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(56, ruleY);
  ctx.lineTo(W - 56, ruleY);
  ctx.stroke();
  ctx.strokeStyle = SEAL;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(W / 2 - 28, ruleY);
  ctx.lineTo(W / 2 + 28, ruleY);
  ctx.stroke();

  const avatarR = 68;
  const ax = W / 2;
  const ay = 286;
  ctx.save();
  ctx.beginPath();
  ctx.arc(ax, ay, avatarR, 0, Math.PI * 2);
  ctx.closePath();
  ctx.clip();
  let avatarDrawn = false;
  if (card.avatar) {
    try {
      const img = await loadImage(card.avatar);
      ctx.drawImage(img, ax - avatarR, ay - avatarR, avatarR * 2, avatarR * 2);
      avatarDrawn = true;
    } catch {
      /* 忽略，回落到首字母 */
    }
  }
  if (!avatarDrawn) {
    ctx.fillStyle = '#F4F4F4';
    ctx.fillRect(ax - avatarR, ay - avatarR, avatarR * 2, avatarR * 2);
    ctx.fillStyle = SEAL;
    ctx.font = `bold 64px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(card.name.charAt(0) || '聚', ax, ay);
  }
  ctx.restore();
  ctx.strokeStyle = '#FFFFFF';
  ctx.lineWidth = 10;
  ctx.beginPath();
  ctx.arc(ax, ay, avatarR + 5, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = SEAL;
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.arc(ax, ay, avatarR + 12, 0, Math.PI * 2);
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = INK;
  ctx.font = `bold 48px ${FONT}`;
  ctx.fillText(card.name || '您的姓名', ax, 428);
  drawTitleBadge(ctx, card.title || '业务顾问', ax, 470);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = GRAY;
  ctx.font = `20px ${FONT}`;
  ctx.fillText(company.fullName, ax, 520);

  if (card.bio.trim()) {
    ctx.fillStyle = '#7A7A7A';
    ctx.font = `22px ${FONT}`;
    const bioLines = wrapText(ctx, card.bio.trim(), 560, 2);
    bioLines.forEach((line, i) => {
      ctx.fillText(line, ax, 556 + i * 32);
    });
  }

  const panelX = 48;
  const panelY = 624;
  const panelW = W - 96;
  const panelH = 168;
  ctx.save();
  ctx.shadowColor = 'rgba(20, 24, 32, 0.06)';
  ctx.shadowBlur = 16;
  ctx.shadowOffsetY = 4;
  ctx.fillStyle = PANEL;
  drawRoundRect(ctx, panelX, panelY, panelW, panelH, 20);
  ctx.fill();
  ctx.restore();
  ctx.strokeStyle = PANEL_LINE;
  ctx.lineWidth = 1.5;
  drawRoundRect(ctx, panelX, panelY, panelW, panelH, 20);
  ctx.stroke();

  const row1Y = panelY + 50;
  const row2Y = panelY + 118;
  const iconR = 22;

  drawPhoneIcon(ctx, panelX + 46, row1Y, iconR);
  ctx.fillStyle = INK;
  ctx.font = `bold 30px ${FONT}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(card.phone, panelX + 84, row1Y + 1);
  ctx.fillStyle = GRAY;
  ctx.font = `18px ${FONT}`;
  ctx.textAlign = 'right';
  ctx.fillText('电话', panelX + panelW - 32, row1Y + 1);

  ctx.strokeStyle = '#E8ECF0';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(panelX + 28, panelY + panelH / 2);
  ctx.lineTo(panelX + panelW - 28, panelY + panelH / 2);
  ctx.stroke();

  drawWechatIcon(ctx, panelX + 46, row2Y, iconR);
  ctx.fillStyle = INK;
  ctx.font = `bold 30px ${FONT}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(card.wechat || '同手机号', panelX + 84, row2Y + 1);
  ctx.fillStyle = GRAY;
  ctx.font = `18px ${FONT}`;
  ctx.textAlign = 'right';
  ctx.fillText('微信', panelX + panelW - 32, row2Y + 1);
  ctx.textBaseline = 'alphabetic';

  if (qrCanvas) {
    const qrSize = 220;
    const qrX = W / 2 - qrSize / 2;
    const qrY = 836;
    ctx.drawImage(qrCanvas, qrX, qrY, qrSize, qrSize);

    ctx.fillStyle = GRAY;
    ctx.font = `20px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.fillText('长按识别二维码 · 查看电子名片', ax, 1110);
  }

  ctx.fillStyle = SEAL;
  ctx.fillRect(0, H - 8, W, 8);

  return canvas.toDataURL('image/png');
}
