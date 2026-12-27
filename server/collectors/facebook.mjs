import { createThrottledFetch, fetchJson, graphInsights, nullableNumber, sleep as defaultSleep } from './shared.mjs';
import { safeRaw } from '../credentials.mjs';

const GRAPH = 'https://graph.facebook.com/v26.0';

export async function collectFacebook({ account, posts, credential, fetchImpl = fetch, sleep = defaultSleep, random = Math.random }) {
  const token = credential;
  // 令牌走 Authorization 请求头，不放进网址（避免出现在任何日志或错误信息里）。
  const options = { headers: { Authorization: `Bearer ${token}` } };
  const request = createThrottledFetch(fetchImpl, sleep, random);
  const page = await fetchJson(request, `${GRAPH}/${encodeURIComponent(account.remote_id)}?fields=followers_count,fan_count`, options, [token]);
  const samples = [];
  for (const post of posts.slice(0, 50)) {
    let video = {};
    let insightData = {};
    try {
      video = await fetchJson(request, `${GRAPH}/${encodeURIComponent(post.remote_id)}?fields=id,permalink_url,created_time,likes.limit(0).summary(true),comments.limit(0).summary(true),shares`, options, [token]);
    } catch (error) {
      if (error.status === 429 || error.status >= 500) throw error;
      video = { unavailable_fields: true };
    }
    try {
      insightData = await fetchJson(request, `${GRAPH}/${encodeURIComponent(post.remote_id)}/video_insights`, options, [token]);
    } catch (error) {
      if (error.status === 429 || error.status >= 500) throw error;
      insightData = { unavailable_fields: true };
    }
    const insights = graphInsights(insightData);
    samples.push({
      postId: post.id,
      // Facebook video_insights 名称依视频/Reels 类型变化，缺失字段保持 NULL。
      views: insights.total_video_views ?? insights.total_video_impressions ?? null,
      likes: nullableNumber(video.likes?.summary?.total_count),
      comments: nullableNumber(video.comments?.summary?.total_count),
      shares: nullableNumber(video.shares?.count),
      saves: null,
      permalink: video.permalink_url || null,
      publishedAt: video.created_time || null,
      raw: safeRaw({ video, insights: insightData }, [token]),
    });
  }
  const followers = nullableNumber(page.followers_count ?? page.fan_count);
  return { followers, accountRaw: safeRaw(page, [token]), samples };
}
