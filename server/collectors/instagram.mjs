import { createThrottledFetch, fetchJson, graphInsights, nullableNumber, sleep as defaultSleep } from './shared.mjs';
import { safeRaw } from '../credentials.mjs';

const GRAPH = 'https://graph.facebook.com/v26.0';

export async function collectInstagram({ account, posts, credential, fetchImpl = fetch, sleep = defaultSleep, random = Math.random }) {
  const token = credential;
  // 令牌走 Authorization 请求头，不放进网址（避免出现在任何日志或错误信息里）。
  const options = { headers: { Authorization: `Bearer ${token}` } };
  const request = createThrottledFetch(fetchImpl, sleep, random);
  const accountData = await fetchJson(request, `${GRAPH}/${encodeURIComponent(account.remote_id)}?fields=followers_count`, options, [token]);
  const samples = [];
  for (const post of posts.slice(0, 50)) {
    const media = await fetchJson(request, `${GRAPH}/${encodeURIComponent(post.remote_id)}?fields=like_count,comments_count,permalink,timestamp,media_product_type`, options, [token]);
    const insightData = await fetchJson(request, `${GRAPH}/${encodeURIComponent(post.remote_id)}/insights?metric=views,reach,saved,shares,total_interactions`, options, [token]);
    const insights = graphInsights(insightData);
    samples.push({
      postId: post.id,
      // Instagram Graph API media 字段。
      views: insights.views ?? null,
      likes: nullableNumber(media.like_count),
      comments: nullableNumber(media.comments_count),
      shares: insights.shares ?? null,
      saves: insights.saved ?? null,
      permalink: media.permalink || null,
      publishedAt: media.timestamp || null,
      raw: safeRaw({ media, insights: insightData }, [token]),
    });
  }
  return { followers: nullableNumber(accountData.followers_count), accountRaw: safeRaw(accountData, [token]), samples };
}
