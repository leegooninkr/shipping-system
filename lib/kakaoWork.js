/**
 * 카카오워크 알림 발송 & Google Drive 임시 사진 업로드 모듈
 * 기존 Code.gs의 메시지 카드 포맷(내용 1차 발송 + 사진 2차 분리 발송) 100% 유지
 */
const { getGoogleAccessToken } = require('./googleAuth');

const DEFAULT_KAKAOWORK_WEBHOOK =
  process.env.KAKAOWORK_WEBHOOK_URL ||
  'https://kakaowork.com/bots/hook/2879e409bd9448aea713abfa05a72d4a';

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Base64 사진을 Google Drive API v3로 업로드 후 공개 썸네일 URL 반환
 */
async function uploadTempPhotoToDrive(photoBase64, fileName) {
  if (!photoBase64) return null;
  try {
    const token = await getGoogleAccessToken();
    const parts = String(photoBase64).split(',');
    const base64Data = parts.length > 1 ? parts[1] : parts[0];
    const mimeMatch = parts[0].match(/:(.*?);/);
    const contentType = mimeMatch ? mimeMatch[1] : 'image/jpeg';
    const cleanName = String(fileName || `part_${Date.now()}.jpg`).replace(/[\\/:*?"<>|]/g, '_');

    const metadata = { name: cleanName, mimeType: contentType };
    if (process.env.DRIVE_TEMP_FOLDER_ID) {
      metadata.parents = [process.env.DRIVE_TEMP_FOLDER_ID.trim()];
    }

    const boundary = '-------anrobotics_upload_' + Date.now();
    const metaPart =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n`;
    const fileHeader =
      `--${boundary}\r\n` +
      `Content-Type: ${contentType}\r\n` +
      `Content-Transfer-Encoding: base64\r\n\r\n`;
    const ending = `\r\n--${boundary}--`;

    const body = metaPart + fileHeader + base64Data + ending;

    const uploadRes = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': `multipart/related; boundary=${boundary}`
        },
        body
      }
    );
    const uploadJson = await uploadRes.json();
    if (!uploadRes.ok || !uploadJson.id) {
      console.error('Drive upload failed:', uploadJson);
      return null;
    }

    const fileId = uploadJson.id;
    // 누구나 링크로 보기 권한 부여 (카카오워크 이미지 블록 로드용)
    await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}/permissions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ role: 'reader', type: 'anyone' })
    });

    return {
      fileId,
      thumbUrl: `https://drive.google.com/thumbnail?id=${fileId}&sz=w1000`
    };
  } catch (err) {
    console.error('uploadTempPhotoToDrive error:', err.message);
    return null;
  }
}

async function deleteTempDrivePhoto(photoData) {
  if (!photoData || !photoData.fileId) return;
  try {
    await sleep(3000); // 카카오워크 서버가 이미지를 캐싱할 여유 시간
    const token = await getGoogleAccessToken();
    await fetch(`https://www.googleapis.com/drive/v3/files/${photoData.fileId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` }
    });
  } catch (err) {
    console.error('deleteTempDrivePhoto error:', err.message);
  }
}

/**
 * 카카오워크 알림 발송 (1차: 내용 카드, 2차: 사진 개별 분리 발송)
 */
async function sendKakaoWorkNotification(actionType, manager, partName, content, photoData) {
  const appKey = (process.env.KAKAOWORK_APP_KEY || '').trim();
  const convId = (process.env.KAKAOWORK_CONV_ID || '').trim();
  const webhookUrl = DEFAULT_KAKAOWORK_WEBHOOK;

  const headerTitle = `부품 ${actionType}`;
  let headerStyle = 'blue';
  if (actionType === '사용') headerStyle = 'yellow';
  if (actionType === '반납') headerStyle = 'red';

  const thumbUrl = photoData && typeof photoData === 'object' ? (photoData.thumbUrl || '') : (typeof photoData === 'string' ? photoData : '');

  const cleanPartName = String(partName || '-').replace(/\s*\((중고|개인재고|개인제품)\)/g, '').trim();
  const cleanContent = String(content || '-').replace(/\s*\/\s*(\(중고\)|중고|사용후 재고 보충|개인재고|개인제품)$/, '').trim() || '-';

  const bodyText =
    `${headerTitle}\n` +
    `담당자 : ${manager || '-'}\n` +
    `부품명 : ${cleanPartName || '-'}\n` +
    `내용 : ${cleanContent}`;

  const baseBlocks = [
    { type: 'header', text: headerTitle, style: headerStyle },
    { type: 'description', term: '구분', content: { type: 'text', text: headerTitle, markdown: false }, accent: true },
    { type: 'description', term: '담당자', content: { type: 'text', text: String(manager || '-'), markdown: false }, accent: true },
    { type: 'description', term: '부품명', content: { type: 'text', text: String(cleanPartName || '-'), markdown: false }, accent: true },
    { type: 'description', term: '내용', content: { type: 'text', text: cleanContent, markdown: false }, accent: false }
  ];

  let contentSent = false;

  if (appKey && convId) {
    try {
      const res = await fetch('https://api.kakaowork.com/v1/messages.send', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${appKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ conversation_id: String(convId), text: bodyText, blocks: baseBlocks })
      });
      const json = await res.json();
      if (json.success) contentSent = true;
    } catch (e) {
      console.error('KakaoWork Bot API error:', e.message);
    }
  }

  if (!contentSent && webhookUrl) {
    try {
      const res = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: bodyText, blocks: baseBlocks })
      });
      if (res.ok) contentSent = true;
    } catch (e) {
      console.error('KakaoWork Webhook error:', e.message);
    }
  }

  if (thumbUrl) {
    try {
      await sleep(250);
      const photoText = `📷 ${headerTitle} 현장 사진`;
      const photoBlocks = [{ type: 'image_link', url: thumbUrl }];
      let photoSent = false;

      if (appKey && convId) {
        try {
          const res = await fetch('https://api.kakaowork.com/v1/messages.send', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${appKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ conversation_id: String(convId), text: photoText, blocks: photoBlocks })
          });
          const json = await res.json();
          if (json.success) photoSent = true;
        } catch (e) {}
      }

      if (!photoSent && webhookUrl) {
        await fetch(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: photoText, blocks: photoBlocks })
        });
      }
    } catch (e) {
      console.error('KakaoWork Photo send error:', e.message);
    }
  }

  return { success: contentSent };
}

module.exports = {
  uploadTempPhotoToDrive,
  deleteTempDrivePhoto,
  sendKakaoWorkNotification
};
