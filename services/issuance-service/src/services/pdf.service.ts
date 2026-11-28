import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { finished } from 'node:stream/promises';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

export function certificateNumberFor(parts: string[], issuedAt: Date) {
  const digest = createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32).toUpperCase();
  return 'NSM-' + issuedAt.getUTCFullYear() + '-' + digest;
}

export function pdfService(directory: string, verificationBase: string) {
  const certDirectory = resolve(directory);
  return {
    async create(input: { certNumber: string; candidateName: string; courseName: string; issuedAt: Date; ruleVersion: number }) {
      const verifyUrl = new URL('/verify/' + encodeURIComponent(input.certNumber), verificationBase).href;
      const qr = await QRCode.toBuffer(verifyUrl, { errorCorrectionLevel: 'M', width: 300, margin: 4 });
      const pdf = new PDFDocument({
        size: 'A4', margin: 54,
        info: { Title: 'SkillPass ' + input.certNumber, Author: 'SkillPass', CreationDate: input.issuedAt, ModDate: input.issuedAt },
      });
      const chunks: Buffer[] = [];
      pdf.on('data', (chunk: Buffer) => chunks.push(chunk));
      const written = finished(pdf);
      const centered = { align: 'center' } as const;
      pdf.fontSize(15).text('SkillPass', centered).moveDown(1.5);
      pdf.fontSize(29).text('Certificate of Completion', centered).moveDown();
      pdf.fontSize(14).text('This certifies that', centered).moveDown();
      pdf.fontSize(23).text(input.candidateName, centered).moveDown();
      pdf.fontSize(14).text('has successfully completed', centered).moveDown();
      pdf.fontSize(20).text(input.courseName, centered).moveDown();
      pdf.fontSize(12).text(input.certNumber, centered).moveDown(0.5);
      pdf.text('Issued ' + input.issuedAt.toISOString().slice(0, 10) + '  |  Course rules v' + input.ruleVersion, centered);
      const qrY = pdf.y + 15;
      pdf.image(qr, (pdf.page.width - 140) / 2, qrY, { width: 140, link: verifyUrl });
      pdf.fontSize(10).text(verifyUrl, 54, qrY + 148, { ...centered, link: verifyUrl });
      pdf.end();
      await written;

      const content = Buffer.concat(chunks);
      const pdfPath = join(certDirectory, input.certNumber + '.pdf');
      await mkdir(certDirectory, { recursive: true });
      const temporary = pdfPath + '.' + randomUUID() + '.tmp';
      try {
        const file = await open(temporary, 'wx', 0o640);
        try {
          await file.writeFile(content);
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(temporary, pdfPath);
        if (process.platform !== 'win32') {
          const directoryHandle = await open(certDirectory, 'r');
          try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
        }
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
      return { pdfPath, sha256Hash: createHash('sha256').update(content).digest('hex') };
    },
  };
}
