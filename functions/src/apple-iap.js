'use strict';
/**
 * apple-iap.js — kiểm chứng giao dịch Apple IAP của Tokutei qua
 * App Store Server API. Dùng bởi exports.verifyApplePurchase (index.js).
 *
 * Luồng kiểm chứng (không tin dữ liệu client gửi lên ngoài transactionId):
 *   1. Ký JWT ES256 bằng khóa API App Store Connect (secrets APPLE_KEY_ID /
 *      APPLE_ISSUER_ID / APPLE_PRIVATE_KEY) để gọi App Store Server API.
 *   2. GET /inApps/v1/transactions/{transactionId} (production, không thấy
 *      thì thử sandbox) -> nhận signedTransactionInfo (JWS do Apple ký).
 *   3. Kiểm chứng JWS: chữ ký ES256 bằng cert lá trong x5c, chuỗi x5c phải
 *      neo vào Apple Root CA - G3 được pin cứng dưới đây.
 *   4. Kiểm tra payload: đúng bundleId + đúng productId Premium, chưa bị
 *      Apple thu hồi (revocationDate).
 *
 * Chỉ khi qua đủ 4 bước, index.js mới ghi Premium cho tài khoản.
 */

const crypto = require('crypto');

const BUNDLE_ID = 'com.donghung.tokuteikensetsu';
const PREMIUM_PRODUCT_ID = 'com.donghung.tokuteikensetsu.premium.lifetime';

// Apple Root CA - G3 — tải từ https://www.apple.com/certificateauthority/
// (SHA-256 fingerprint 63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:
//  7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79).
const APPLE_ROOT_CA_G3_PEM = `-----BEGIN CERTIFICATE-----
MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwS
QXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9u
IEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcN
MTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBS
b290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9y
aXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49
AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtf
TjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517
IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySr
MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gA
MGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4
at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM
6BgD56KyKA==
-----END CERTIFICATE-----`;

function b64urlJson(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

/** JWT ES256 cho App Store Server API (hạn 10 phút, bid = bundle của app). */
function makeAppStoreJwt({ keyId, issuerId, privateKeyPem }) {
  if (!keyId || !issuerId || !privateKeyPem) {
    throw new Error('apple-secrets-missing');
  }
  const now = Math.floor(Date.now() / 1000);
  const signingInput =
    b64urlJson({ alg: 'ES256', kid: keyId, typ: 'JWT' }) +
    '.' +
    b64urlJson({ iss: issuerId, iat: now, exp: now + 600, aud: 'appstoreconnect-v1', bid: BUNDLE_ID });
  const signer = crypto.createSign('SHA256');
  signer.update(signingInput);
  signer.end();
  const sig = signer.sign({ key: privateKeyPem, dsaEncoding: 'ieee-p1363' });
  return signingInput + '.' + sig.toString('base64url');
}

/** Lấy signedTransactionInfo của 1 giao dịch; production trước, sandbox sau.
    Trả null khi cả 2 môi trường đều 404 (giao dịch không tồn tại). */
async function fetchSignedTransaction(transactionId, jwt) {
  const hosts = [
    'https://api.storekit.itunes.apple.com',
    'https://api.storekit-sandbox.itunes.apple.com',
  ];
  for (const host of hosts) {
    const res = await fetch(`${host}/inApps/v1/transactions/${encodeURIComponent(transactionId)}`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(`appstore-api-${res.status}`);
    const data = await res.json();
    if (data && data.signedTransactionInfo) return data.signedTransactionInfo;
    throw new Error('appstore-api-no-signed-info');
  }
  return null;
}

/** Giải mã + kiểm chứng JWS của Apple (xem bước 3 ở đầu file). */
function verifySignedTransaction(jws) {
  const parts = String(jws).split('.');
  if (parts.length !== 3) throw new Error('jws-format');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  if (header.alg !== 'ES256' || !Array.isArray(header.x5c) || header.x5c.length < 2) {
    throw new Error('jws-header');
  }
  const certs = header.x5c.map((c) => new crypto.X509Certificate(Buffer.from(c, 'base64')));
  const chain = [...certs, new crypto.X509Certificate(APPLE_ROOT_CA_G3_PEM)];
  for (let i = 0; i < chain.length - 1; i++) {
    if (chain[i].issuer !== chain[i + 1].subject) throw new Error('jws-chain-name');
    if (!chain[i].verify(chain[i + 1].publicKey)) throw new Error('jws-chain-signature');
  }
  const verifier = crypto.createVerify('SHA256');
  verifier.update(parts[0] + '.' + parts[1]);
  verifier.end();
  const ok = verifier.verify(
    { key: certs[0].publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(parts[2], 'base64url')
  );
  if (!ok) throw new Error('jws-signature');
  return payload;
}

/** Kiểm tra payload giao dịch có đúng là gói Premium Trọn đời của Tokutei. */
function assertPremiumTransaction(payload) {
  if (!payload || payload.bundleId !== BUNDLE_ID) throw new Error('tx-bundle-mismatch');
  if (payload.productId !== PREMIUM_PRODUCT_ID) throw new Error('tx-product-mismatch');
  if (payload.revocationDate) throw new Error('tx-revoked');
  return {
    transactionId: String(payload.transactionId),
    originalTransactionId: String(payload.originalTransactionId || payload.transactionId),
    environment: payload.environment || null,
    purchaseDate: typeof payload.purchaseDate === 'number' ? payload.purchaseDate : null,
  };
}

/**
 * Kiểm chứng trọn gói: transactionId -> thông tin giao dịch đã xác thực,
 * hoặc null nếu Apple không có giao dịch này. Ném lỗi khi Apple trả lỗi
 * hoặc JWS không hợp lệ (index.js map sang HttpsError tương ứng).
 */
async function verifyPremiumTransaction({ transactionId, secrets }) {
  const jwt = makeAppStoreJwt(secrets);
  const jws = await fetchSignedTransaction(transactionId, jwt);
  if (!jws) return null;
  return assertPremiumTransaction(verifySignedTransaction(jws));
}

module.exports = {
  BUNDLE_ID,
  PREMIUM_PRODUCT_ID,
  verifyPremiumTransaction,
  // Cho test cục bộ (test/apple-iap-test.js) — không dùng ở runtime.
  _test: { makeAppStoreJwt, verifySignedTransaction, assertPremiumTransaction },
};
