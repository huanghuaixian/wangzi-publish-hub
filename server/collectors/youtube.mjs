import { createThrottledFetch, fetchJson, nullableNumber, sleep as defaultSleep } from './shared.mjs';
import { safeRaw } from '../credentials.mjs';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/youtube/v3';

export async function collectYoutube({ account, posts, credential, fetchImpl = fetch, sleep = defaultSleep, random = Math.random }) {
  let oauth;
  try { oauth = JSON.parse(credential); } catch { throw new Error('需重新授权'); }
  if (!oauth.client_id || !oauth.client_secret || !oauth.refresh_token) throw new Error('需重新授权');
  const request = createThrottledFetch(fetchImpl, sleep, random);
  const tokenPayload = await fetchJson(request, TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: oauth.client_id,
      client_secret: oauth.client_secret,
      refresh_token: oauth.refresh_token,
      grant_type: 'refresh_token',
    }),
  }, [oauth.client_secret, oauth.refresh_token]);
  const accessToken = tokenPayload.access_token;
  if (!accessToken) throw new Error('需重新授权');
  const headers = { Authorization: `Bearer ${accessToken}` };
  const channels = await fetchJson(request, `${API}/channels?part=statistics&mine=true`, { headers }, [accessToken, oauth.client_secret, oauth.refresh_token]);
  const channel = channels.items?.[0];
  if (!channel || channel.id !== account.remote_id) throw new Error('YouTube 频道 ID 与账号配置不一致');
  const samples = [];
  for (const post of posts.slice(0, 50)) {
    const response = await fetchJson(request, `${API}/videos?part=statistics&id=${encodeURIComponent(post.remote_id)}`, { headers }, [accessToken, oauth.client_secret, oauth.refresh_token]);
    const statistics = response.items?.[0]?.statistics || {};
    samples.push({
      postId: post.id,
      // YouTube Data API v3 statistics；favoriteCount 已弃用，转发与收藏保持 NULL。
      views: nullableNumber(statistics.viewCount),
      likes: nullableNumber(statistics.likeCount),
      comments: nullableNumber(statistics.commentCount),
      shares: null,
      saves: null,
      permalink: `https://www.youtube.com/watch?v=${encodeURIComponent(post.remote_id)}`,
      publishedAt: null,
      raw: safeRaw(response, [accessToken, oauth.client_secret, oauth.refresh_token]),
    });
  }
  return {
    followers: nullableNumber(channel.statistics?.subscriberCount),
    accountRaw: safeRaw(channels, [accessToken, oauth.client_secret, oauth.refresh_token]),
    samples,
  };
}
