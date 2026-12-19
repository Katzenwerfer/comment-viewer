// ==UserScript==
// @name        YouTube Comment Viewer Companion
// @namespace   https://github.com/sameerdash2/comment-viewer
// @version     1.2.0
// @description Fallback client-side YouTube video & Community Post comment loader for commentviewer.com.
// @match       https://commentviewer.com/*
// @grant       GM_xmlhttpRequest
// @connect     www.youtube.com
// @run-at      document-idle
// ==/UserScript==

/* global GM_xmlhttpRequest */

(function () {
    'use strict';

    const FETCH_TIMEOUT_MS = 30000;
    const PAGE_DELAY_MS = 100;
    const MAX_RETRIES = 5;
    const MAX_REPLIES = 1000;

    const ALLOWED_ENDPOINTS = [
        { method: 'GET', pattern: /^https:\/\/www\.youtube\.com\/watch\?/ },
        { method: 'GET', pattern: /^https:\/\/www\.youtube\.com\/post\/[\w-]+(\?|$)/ },
        { method: 'POST', pattern: /^https:\/\/www\.youtube\.com\/youtubei\/v1\/next(\?|$)/ },
        { method: 'POST', pattern: /^https:\/\/www\.youtube\.com\/youtubei\/v1\/browse(\?|$)/ },
    ];
    const FORBIDDEN_HEADERS = new Set(['cookie', 'origin', 'referer']);

    function sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function escapeHtml(str) {
        if (str === null || str === undefined) {
            return '';
        }
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function formatTextAsHtml(str) {
        return escapeHtml(str).replace(/\r?\n/g, '<br>');
    }

    function extractPostId(input) {
        if (!input || typeof input !== 'string') {
            return null;
        }
        const trimmed = input.trim().substring(0, 255);
        const urlMatch = /(?:youtube\.com\/post\/|[?&]lb=)(Ug[\w-]{20,})/.exec(trimmed);
        if (urlMatch) {
            return urlMatch[1];
        }
        const rawMatch = /^(Ug[\w-]{20,})$/.exec(trimmed);
        return rawMatch ? rawMatch[1] : null;
    }

    function extractVideoId(input) {
        if (!input || typeof input !== 'string') {
            return null;
        }
        const trimmed = input.trim().substring(0, 255);
        const videoIdPattern = /(?:v=|youtu\.be\/|shorts\/|live\/)([\w-]{11})/;
        const match = videoIdPattern.exec(trimmed) ?? /([\w-]{11})$/.exec(trimmed);
        return match ? match[1] : null;
    }

    function extractTarget(input) {
        const postId = extractPostId(input);
        if (postId) {
            return { type: 'post', id: postId };
        }
        const videoId = extractVideoId(input);
        if (videoId) {
            return { type: 'video', id: videoId };
        }
        return null;
    }

    function hasLinkedComment(input) {
        if (!input || typeof input !== 'string') {
            return false;
        }
        return /lc=([\w.-]+)/.test(input);
    }

    function isAllowedRequest(url, method) {
        return ALLOWED_ENDPOINTS.some((rule) => rule.method === method && rule.pattern.test(url));
    }

    function sanitizeHeaders(headers) {
        const clean = {};
        if (!headers || typeof headers !== 'object') {
            return clean;
        }
        for (const [key, value] of Object.entries(headers)) {
            if (!FORBIDDEN_HEADERS.has(key.toLowerCase())) {
                clean[key] = value;
            }
        }
        return clean;
    }

    function resolveGmRequest() {
        if (typeof globalThis.GM_xmlhttpRequest === 'function') {
            return globalThis.GM_xmlhttpRequest;
        }
        if (globalThis.GM && typeof globalThis.GM.xmlHttpRequest === 'function') {
            return globalThis.GM.xmlHttpRequest.bind(globalThis.GM);
        }
        return null;
    }

    function ytFetch(url, { method = 'GET', headers = {}, body = null, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
        const upperMethod = String(method).toUpperCase();
        if (!isAllowedRequest(url, upperMethod)) {
            return Promise.reject(new Error(`Blocked request to disallowed endpoint: ${upperMethod} ${url}`));
        }

        const gmRequest = resolveGmRequest();
        if (!gmRequest) {
            return Promise.reject(new Error('GM_xmlhttpRequest is unavailable in this userscript environment.'));
        }

        const safeHeaders = sanitizeHeaders(headers);

        return new Promise((resolve, reject) => {
            gmRequest({
                method: upperMethod,
                url,
                headers: safeHeaders,
                data: body,
                anonymous: true,
                timeout: timeoutMs,
                onload(response) {
                    const status = Number(response.status) || 0;
                    resolve({
                        ok: status >= 200 && status < 300,
                        status,
                        text: response.responseText ?? '',
                    });
                },
                onerror() {
                    reject(new Error(`Network error fetching ${url}`));
                },
                ontimeout() {
                    reject(new Error(`Request timed out after ${timeoutMs}ms: ${url}`));
                },
            });
        });
    }

    function extractJsonObject(source, marker) {
        const markerIdx = source.indexOf(marker);
        if (markerIdx === -1) {
            return null;
        }
        const start = source.indexOf('{', markerIdx + marker.length);
        if (start === -1) {
            return null;
        }

        let depth = 0;
        let inString = false;
        let escaped = false;

        for (let i = start; i < source.length; i++) {
            const ch = source[i];
            if (inString) {
                if (escaped) {
                    escaped = false;
                } else if (ch === '\\') {
                    escaped = true;
                } else if (ch === '"') {
                    inString = false;
                }
                continue;
            }

            if (ch === '"') {
                inString = true;
            } else if (ch === '{') {
                depth++;
            } else if (ch === '}') {
                depth--;
                if (depth === 0) {
                    try {
                        return JSON.parse(source.slice(start, i + 1));
                    } catch {
                        return null;
                    }
                }
            }
        }
        return null;
    }

    function extractYtcfg(html) {
        const merged = {};
        let searchFrom = 0;
        const marker = 'ytcfg.set(';
        while (searchFrom < html.length) {
            const idx = html.indexOf(marker, searchFrom);
            if (idx === -1) {
                break;
            }
            const obj = extractJsonObject(html.slice(idx), marker);
            if (obj && typeof obj === 'object') {
                Object.assign(merged, obj);
            }
            searchFrom = idx + marker.length;
        }
        return merged;
    }

    function parseCompactCount(raw) {
        if (raw === null || raw === undefined) {
            return { value: 0, text: '', approximate: false };
        }
        if (typeof raw === 'number' && Number.isFinite(raw)) {
            const value = Math.max(0, Math.round(raw));
            return {
                value,
                text: value > 0 ? value.toLocaleString() : '',
                approximate: false,
            };
        }

        const str = String(raw).trim();
        if (!str) {
            return { value: 0, text: '', approximate: false };
        }

        const match = /^([\d,.]+)\s*([KMB])?$/i.exec(str);
        if (!match) {
            const digitsOnly = Number(str.replace(/[^\d]/g, ''));
            if (Number.isFinite(digitsOnly) && digitsOnly > 0) {
                return { value: digitsOnly, text: digitsOnly.toLocaleString(), approximate: false };
            }
            return { value: 0, text: '', approximate: false };
        }

        const num = parseFloat(match[1].replace(/,/g, ''));
        if (!Number.isFinite(num) || num <= 0) {
            return { value: 0, text: '', approximate: false };
        }

        const suffix = match[2] ? match[2].toUpperCase() : '';
        const multipliers = { '': 1, K: 1e3, M: 1e6, B: 1e9 };
        const value = Math.round(num * (multipliers[suffix] || 1));

        if (suffix) {
            return {
                value,
                text: `~${match[1]}${suffix}`,
                approximate: true,
            };
        }
        return {
            value,
            text: value.toLocaleString(),
            approximate: false,
        };
    }

    function extractCompactCountFromText(raw) {
        if (raw === null || raw === undefined) {
            return { value: 0, text: '', approximate: false };
        }
        if (typeof raw === 'number') {
            return parseCompactCount(raw);
        }
        const match = /(\d[\d,.]*\s*[KMB]?)\b/i.exec(String(raw));
        if (!match) {
            return { value: 0, text: '', approximate: false };
        }
        return parseCompactCount(match[1]);
    }

    function extractRunsText(runsOrSimple) {
        if (!runsOrSimple) {
            return '';
        }
        if (typeof runsOrSimple === 'string') {
            return runsOrSimple;
        }
        if (typeof runsOrSimple.simpleText === 'string') {
            return runsOrSimple.simpleText;
        }
        if (Array.isArray(runsOrSimple.runs)) {
            return runsOrSimple.runs.map((r) => r?.text ?? '').join('');
        }
        return '';
    }

    function findAllByKey(root, targetKey, results = [], visited = new Set()) {
        if (!root || typeof root !== 'object' || visited.has(root)) {
            return results;
        }
        visited.add(root);

        if (Array.isArray(root)) {
            for (const item of root) {
                findAllByKey(item, targetKey, results, visited);
            }
            return results;
        }

        if (Object.prototype.hasOwnProperty.call(root, targetKey)) {
            results.push(root[targetKey]);
        }
        for (const value of Object.values(root)) {
            if (value && typeof value === 'object') {
                findAllByKey(value, targetKey, results, visited);
            }
        }
        return results;
    }

    function resolveInnerTubeEndpoint(apiUrl, fallback = 'next') {
        if (typeof apiUrl === 'string') {
            if (apiUrl.includes('/youtubei/v1/browse')) {
                return 'browse';
            }
            if (apiUrl.includes('/youtubei/v1/next')) {
                return 'next';
            }
        }
        return fallback;
    }

    function extractContinuationFromEndpointObj(endpointObj, defaultEndpoint = 'next') {
        const token = endpointObj?.continuationCommand?.token;
        if (!token) {
            return null;
        }
        const apiUrl = endpointObj?.commandMetadata?.webCommandMetadata?.apiUrl;
        return {
            token,
            endpoint: resolveInnerTubeEndpoint(apiUrl, defaultEndpoint),
        };
    }

    function findCommentsContinuationInData(ytInitialData, defaultEndpoint = 'next') {
        const contents = ytInitialData?.contents?.twoColumnWatchNextResults?.results?.results?.contents;
        if (Array.isArray(contents)) {
            for (const item of contents) {
                const sec = item?.itemSectionRenderer;
                if (sec && (sec.sectionIdentifier === 'comment-item-section' || sec.targetId === 'comments-section')) {
                    const cont = extractContinuationTarget(sec.contents?.[0], defaultEndpoint);
                    if (cont) {
                        return cont;
                    }
                }
            }
        }

        const tabs = ytInitialData?.contents?.twoColumnBrowseResultsRenderer?.tabs;
        if (Array.isArray(tabs)) {
            for (const tab of tabs) {
                const sectionContents = tab?.tabRenderer?.content?.sectionListRenderer?.contents;
                if (!Array.isArray(sectionContents)) {
                    continue;
                }
                for (const item of sectionContents) {
                    const sec = item?.itemSectionRenderer;
                    if (sec && (sec.sectionIdentifier === 'comment-item-section' || sec.targetId === 'comments-section')) {
                        for (const secItem of sec.contents || []) {
                            const cont = extractContinuationTarget(secItem, defaultEndpoint);
                            if (cont) {
                                return cont;
                            }
                        }
                    }
                }
            }
        }

        const panels = ytInitialData?.engagementPanels;
        if (Array.isArray(panels)) {
            for (const panel of panels) {
                const renderer = panel?.engagementPanelSectionListRenderer;
                if (renderer?.panelIdentifier === 'engagement-panel-comments-section') {
                    const cont = findFirstContinuationInObject(renderer, defaultEndpoint);
                    if (cont) {
                        return cont;
                    }
                }
            }
        }

        return null;
    }

    function findFirstContinuationInObject(root, defaultEndpoint = 'next', visited = new Set()) {
        if (!root || typeof root !== 'object' || visited.has(root)) {
            return null;
        }
        visited.add(root);

        if (Array.isArray(root)) {
            for (const item of root) {
                const found = findFirstContinuationInObject(item, defaultEndpoint, visited);
                if (found) {
                    return found;
                }
            }
            return null;
        }

        if (root.continuationCommand?.token) {
            return extractContinuationFromEndpointObj(root, defaultEndpoint);
        }

        for (const value of Object.values(root)) {
            if (value && typeof value === 'object') {
                const found = findFirstContinuationInObject(value, defaultEndpoint, visited);
                if (found) {
                    return found;
                }
            }
        }
        return null;
    }

    function findAllContinuationsInObject(root, defaultEndpoint = 'next', results = [], visited = new Set()) {
        if (!root || typeof root !== 'object' || visited.has(root)) {
            return results;
        }
        visited.add(root);

        if (Array.isArray(root)) {
            for (const item of root) {
                findAllContinuationsInObject(item, defaultEndpoint, results, visited);
            }
            return results;
        }

        if (root.continuationCommand?.token) {
            const cont = extractContinuationFromEndpointObj(root, defaultEndpoint);
            if (cont) {
                results.push(cont);
            }
        }

        for (const value of Object.values(root)) {
            if (value && typeof value === 'object') {
                findAllContinuationsInObject(value, defaultEndpoint, results, visited);
            }
        }
        return results;
    }

    function extractContinuationTarget(item, defaultEndpoint = 'next') {
        const cir = item?.continuationItemRenderer;
        if (!cir) {
            return null;
        }
        const direct =
            extractContinuationFromEndpointObj(cir.continuationEndpoint, defaultEndpoint) ||
            extractContinuationFromEndpointObj(cir.button?.buttonRenderer?.command, defaultEndpoint) ||
            extractContinuationFromEndpointObj(cir.button?.buttonRenderer?.serviceEndpoint, defaultEndpoint);
        if (direct) {
            return direct;
        }
        return findFirstContinuationInObject(cir, defaultEndpoint);
    }

    function buildEntityMap(response) {
        const comments = new Map();
        const surfaces = new Map();
        const mutations = response?.frameworkUpdates?.entityBatchUpdate?.mutations;
        if (!Array.isArray(mutations)) {
            return { comments, surfaces };
        }
        for (const mutation of mutations) {
            if (!mutation?.entityKey || !mutation?.payload) {
                continue;
            }
            if (mutation.payload.commentEntityPayload) {
                comments.set(mutation.entityKey, mutation.payload.commentEntityPayload);
            } else if (mutation.payload.commentSurfaceEntityPayload) {
                surfaces.set(mutation.entityKey, mutation.payload.commentSurfaceEntityPayload);
            }
        }
        return { comments, surfaces };
    }

    function pickBestHttpsSourceUrl(sources) {
        if (!Array.isArray(sources) || sources.length === 0) {
            return null;
        }
        let bestUrl = null;
        let bestArea = -1;
        for (const src of sources) {
            const url = typeof src?.url === 'string' ? src.url : '';
            if (!/^https:\/\//i.test(url)) {
                continue;
            }
            const width = Number(src.width) || 0;
            const height = Number(src.height) || 0;
            const area = width * height;
            if (area >= bestArea) {
                bestArea = area;
                bestUrl = url;
            }
        }
        return bestUrl;
    }

    function extractCommentImageAttachment(surface, entity) {
        const vm = surface?.imageAttachmentViewModel?.commentImageAttachmentViewModel;
        if (vm && typeof vm === 'object') {
            const url = pickBestHttpsSourceUrl(vm.image?.sources);
            const alt = vm.rendererContext?.accessibilityContext?.label || 'Comment GIF';
            const unavailableText = vm.unavailableText || 'GIF unavailable';
            return { url, alt, unavailableText };
        }

        const fallbackSources = entity?.attachment?.imageAttachmentPayload?.sources;
        if (Array.isArray(fallbackSources)) {
            const url = pickBestHttpsSourceUrl(fallbackSources);
            if (url) {
                return { url, alt: 'Comment GIF', unavailableText: 'GIF unavailable' };
            }
        }

        return null;
    }

    function parseCommentFromModelOrRenderer(viewModel, legacyRenderer, entityMap, isReply) {
        if (viewModel) {
            const commentsMap = entityMap?.comments instanceof Map ? entityMap.comments : entityMap;
            const surfacesMap = entityMap?.surfaces instanceof Map ? entityMap.surfaces : null;
            const entity = commentsMap instanceof Map ? commentsMap.get(viewModel.commentKey) : null;
            if (entity) {
                const surface = surfacesMap && viewModel.commentSurfaceKey
                    ? surfacesMap.get(viewModel.commentSurfaceKey)
                    : null;
                const props = entity.properties || {};
                const author = entity.author || {};
                const toolbar = entity.toolbar || {};
                const likeParsed = parseCompactCount(toolbar.likeCountNotliked || toolbar.likeCountLiked || '');
                const replyParsed = isReply ? { value: 0 } : parseCompactCount(toolbar.replyCount || '');
                const rawText = typeof props.content === 'string' ? props.content : (props.content?.content ?? '');

                return {
                    id: props.commentId || viewModel.commentId || '',
                    textDisplay: formatTextAsHtml(rawText),
                    imageAttachment: extractCommentImageAttachment(surface, entity),
                    authorDisplayName: escapeHtml(author.displayName || ''),
                    authorProfileImageUrl: author.avatarThumbnailUrl || '',
                    authorChannelId: author.channelId || '',
                    likeCount: likeParsed.value,
                    likeCountText: likeParsed.text,
                    publishedAt: null,
                    updatedAt: null,
                    publishedAtText: escapeHtml(props.publishedTime || ''),
                    totalReplyCount: replyParsed.value,
                    isPinned: Boolean(viewModel.pinnedText),
                };
            }
        }

        if (legacyRenderer) {
            const likeTextRaw = extractRunsText(legacyRenderer.voteCount) || legacyRenderer.likeCount || '';
            const likeParsed = parseCompactCount(likeTextRaw);
            const replyParsed = isReply ? { value: 0 } : parseCompactCount(legacyRenderer.replyCount || 0);
            const thumbs = legacyRenderer.authorThumbnail?.thumbnails;
            const avatarUrl = Array.isArray(thumbs) && thumbs.length > 0 ? thumbs[thumbs.length - 1].url : '';
            const publishedText = extractRunsText(legacyRenderer.publishedTimeText);

            return {
                id: legacyRenderer.commentId || '',
                textDisplay: formatTextAsHtml(extractRunsText(legacyRenderer.contentText)),
                imageAttachment: null,
                authorDisplayName: escapeHtml(extractRunsText(legacyRenderer.authorText)),
                authorProfileImageUrl: avatarUrl,
                authorChannelId: legacyRenderer.authorEndpoint?.browseEndpoint?.browseId || '',
                likeCount: likeParsed.value,
                likeCountText: likeParsed.text,
                publishedAt: null,
                updatedAt: null,
                publishedAtText: escapeHtml(publishedText),
                totalReplyCount: replyParsed.value,
                isPinned: Boolean(legacyRenderer.pinnedCommentBadge),
            };
        }

        return null;
    }

    function extractReplyContinuation(thread, defaultEndpoint = 'next') {
        const repliesRenderer = thread?.replies?.commentRepliesRenderer;
        if (!repliesRenderer) {
            return null;
        }
        for (const list of [repliesRenderer.contents, repliesRenderer.subThreads]) {
            if (!Array.isArray(list)) {
                continue;
            }
            for (const item of list) {
                const cont = extractContinuationTarget(item, defaultEndpoint);
                if (cont) {
                    return cont;
                }
            }
        }
        return findFirstContinuationInObject(repliesRenderer, defaultEndpoint);
    }

    function synthesizeVideoObject(videoId, playerResponse, ytInitialData) {
        const details = playerResponse?.videoDetails || {};
        const micro = playerResponse?.microformat?.playerMicroformatRenderer || {};
        const thumbnails = details.thumbnail?.thumbnails || micro.thumbnail?.thumbnails || [];
        const thumbUrl = thumbnails.length > 0
            ? (thumbnails.find((t) => t.width >= 320) || thumbnails[thumbnails.length - 1]).url
            : `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;

        let liveBroadcastContent = 'none';
        if (details.isLive || (details.isLiveContent && micro.liveBroadcastDetails?.isLiveNow)) {
            liveBroadcastContent = 'live';
        } else if (details.isUpcoming) {
            liveBroadcastContent = 'upcoming';
        }

        let likeCount;
        const likeViewModels = findAllByKey(ytInitialData, 'likeButtonViewModel');
        for (const lvm of likeViewModels) {
            const title = lvm?.toggleButtonViewModel?.toggleButtonViewModel?.defaultButtonViewModel?.buttonViewModel?.accessibilityText
                || lvm?.toggleButtonViewModel?.toggleButtonViewModel?.defaultButtonViewModel?.buttonViewModel?.title;
            if (title) {
                const parsed = parseCompactCount(title.replace(/[^0-9.,KMB]/gi, ''));
                if (parsed.value > 0) {
                    likeCount = String(parsed.value);
                    break;
                }
            }
        }
        if (likeCount === undefined) {
            const headerCounters = findAllByKey(ytInitialData, 'factoidRenderer');
            for (const f of headerCounters) {
                const label = extractRunsText(f?.label).toLowerCase();
                if (label.includes('like')) {
                    const parsed = parseCompactCount(extractRunsText(f?.value));
                    if (parsed.value > 0) {
                        likeCount = String(parsed.value);
                        break;
                    }
                }
            }
        }

        let commentCount = '0';
        const panels = ytInitialData?.engagementPanels;
        if (Array.isArray(panels)) {
            for (const panel of panels) {
                const renderer = panel?.engagementPanelSectionListRenderer;
                if (renderer?.panelIdentifier === 'engagement-panel-comments-section') {
                    const countText = extractRunsText(
                        renderer?.header?.engagementPanelTitleHeaderRenderer?.contextualInfo
                    );
                    const parsed = parseCompactCount(countText);
                    if (parsed.value > 0) {
                        commentCount = String(parsed.value);
                    }
                }
            }
        }

        const videoObj = {
            id: videoId,
            snippet: {
                title: details.title || micro.title?.simpleText || videoId,
                channelId: details.channelId || micro.externalChannelId || '',
                channelTitle: details.author || micro.ownerChannelName || '',
                publishedAt: micro.publishDate || micro.uploadDate || '',
                thumbnails: {
                    medium: { url: thumbUrl },
                },
                liveBroadcastContent,
            },
            statistics: {
                viewCount: details.viewCount || String(micro.viewCount || '0'),
                commentCount,
            },
        };

        if (likeCount !== undefined) {
            videoObj.statistics.likeCount = likeCount;
        }
        if (micro.liveBroadcastDetails) {
            videoObj.liveStreamingDetails = {
                actualStartTime: micro.liveBroadcastDetails.startTimestamp,
                scheduledStartTime: micro.liveBroadcastDetails.startTimestamp,
                concurrentViewers: details.viewCount || '0',
            };
        }

        return videoObj;
    }

    function pickBestThumbnailUrl(thumbnails) {
        if (!Array.isArray(thumbnails) || thumbnails.length === 0) {
            return '';
        }
        return thumbnails[thumbnails.length - 1]?.url || thumbnails[0]?.url || '';
    }

    function extractPostAttachment(attachment) {
        if (!attachment || typeof attachment !== 'object') {
            return null;
        }

        if (attachment.backstageImageRenderer) {
            const url = pickBestThumbnailUrl(attachment.backstageImageRenderer.image?.thumbnails);
            return url ? { type: 'images', images: [{ url }] } : null;
        }

        if (attachment.postMultiImageRenderer) {
            const items = attachment.postMultiImageRenderer.images || [];
            const images = items
                .map((it) => ({
                    url: pickBestThumbnailUrl(it?.backstageImageRenderer?.image?.thumbnails),
                }))
                .filter((img) => Boolean(img.url));
            return images.length > 0 ? { type: 'images', images } : null;
        }

        if (attachment.pollRenderer) {
            const poll = attachment.pollRenderer;
            const choices = (poll.choices || []).map((c) => ({
                text: extractRunsText(c?.text),
                votePercentage: extractRunsText(c?.votePercentageIfSelected) || extractRunsText(c?.votePercentage) || '',
                numVotes: c?.numVotes ?? null,
            }));
            return {
                type: 'poll',
                choices,
                totalVotes: extractRunsText(poll.totalVotes),
            };
        }

        if (attachment.quizRenderer) {
            const quiz = attachment.quizRenderer;
            const choices = (quiz.choices || []).map((c) => ({
                text: extractRunsText(c?.text),
                isCorrect: Boolean(c?.isCorrect),
                explanation: extractRunsText(c?.explanation),
            }));
            return {
                type: 'quiz',
                choices,
                totalVotes: extractRunsText(quiz.totalVotes),
            };
        }

        if (attachment.videoRenderer) {
            const vid = attachment.videoRenderer;
            const videoId = vid.videoId || '';
            const title = extractRunsText(vid.title);
            const thumbnail = pickBestThumbnailUrl(vid.thumbnail?.thumbnails);
            const lengthText = extractRunsText(vid.lengthText);
            const channelName = extractRunsText(vid.ownerText || vid.shortBylineText);
            return {
                type: 'video',
                videoId,
                title,
                thumbnail,
                lengthText,
                channelName,
            };
        }

        if (attachment.playlistRenderer) {
            const pl = attachment.playlistRenderer;
            const playlistId = pl.playlistId || '';
            const title = extractRunsText(pl.title);
            const thumbnail = pickBestThumbnailUrl(pl.thumbnails?.[0]?.thumbnails || pl.thumbnail?.thumbnails);
            const videoCountText = extractRunsText(pl.videoCountText || pl.videoCountShortText);
            return {
                type: 'playlist',
                playlistId,
                title,
                thumbnail,
                videoCountText,
            };
        }

        return null;
    }

    function extractPostFailureReason(ytInitialData) {
        const alerts = [
            ...findAllByKey(ytInitialData, 'alertRenderer'),
            ...findAllByKey(ytInitialData, 'alertWithButtonRenderer'),
        ];
        for (const alert of alerts) {
            const text = extractRunsText(alert?.text);
            if (text) {
                return text;
            }
        }
        return 'Community post not found, deleted, or members-only (requires sign-in).';
    }

    function synthesizePostObject(postId, ytInitialData) {
        const thread = findAllByKey(ytInitialData, 'backstagePostThreadRenderer')[0] || null;
        const sharedWrapper = thread?.post?.sharedPostRenderer || null;
        const post = thread?.post?.backstagePostRenderer || sharedWrapper || null;
        if (!post) {
            throw new Error(extractPostFailureReason(ytInitialData));
        }

        const authorName = extractRunsText(post.authorText) || 'Unknown';
        const channelId = post.authorEndpoint?.browseEndpoint?.browseId || '';
        const rawAuthorPath = post.authorEndpoint?.commandMetadata?.webCommandMetadata?.url
            || (channelId ? `/channel/${channelId}` : '');
        const channelUrl = rawAuthorPath.startsWith('http')
            ? rawAuthorPath
            : (rawAuthorPath ? `https://www.youtube.com${rawAuthorPath}` : '');
        const authorAvatar = pickBestThumbnailUrl(post.authorThumbnail?.thumbnails);
        const publishedTimeText = extractRunsText(post.publishedTimeText);
        const bodyText = extractRunsText(post.contentText || post.content);

        const firstLine = bodyText
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => line.length > 0) || '';
        const titleSnippet = firstLine
            ? (firstLine.length > 100 ? `${firstLine.slice(0, 97)}...` : firstLine)
            : `Community Post by ${authorName}`;

        const actionBtns = post.actionButtons?.commentActionButtonsRenderer;
        const likeRaw = extractRunsText(post.voteCount)
            || extractRunsText(actionBtns?.likeButton?.toggleButtonRenderer?.defaultText)
            || actionBtns?.likeButton?.toggleButtonRenderer?.accessibility?.label
            || '';
        const likeParsed = extractCompactCountFromText(likeRaw);

        const replyBtn = actionBtns?.replyButton?.buttonRenderer;
        const replyVm = actionBtns?.replyButton?.buttonViewModel;
        const commentRaw = extractRunsText(replyBtn?.text)
            || replyBtn?.accessibility?.label
            || replyBtn?.accessibilityData?.accessibilityData?.label
            || replyVm?.title
            || replyVm?.accessibilityText
            || '';
        let commentParsed = extractCompactCountFromText(commentRaw);
        let commentCountKnown = commentParsed.value > 0;

        if (!commentCountKnown) {
            const headers = findAllByKey(ytInitialData, 'commentsHeaderRenderer');
            for (const header of headers) {
                const countStr = extractRunsText(header?.countText) || extractRunsText(header?.commentsCount);
                if (countStr) {
                    const parsed = extractCompactCountFromText(countStr);
                    if (parsed.value > 0 || /^\s*0\b/.test(countStr)) {
                        commentParsed = parsed;
                        commentCountKnown = true;
                        break;
                    }
                }
            }
        }

        if (!commentCountKnown && Array.isArray(ytInitialData?.engagementPanels)) {
            for (const panel of ytInitialData.engagementPanels) {
                const renderer = panel?.engagementPanelSectionListRenderer;
                if (renderer?.panelIdentifier === 'engagement-panel-comments-section') {
                    const countText = extractRunsText(
                        renderer?.header?.engagementPanelTitleHeaderRenderer?.contextualInfo
                    );
                    if (countText) {
                        const parsed = extractCompactCountFromText(countText);
                        if (parsed.value > 0 || /^\s*0\b/.test(countText)) {
                            commentParsed = parsed;
                            commentCountKnown = true;
                            break;
                        }
                    }
                }
            }
        }

        let attachment = null;
        if (sharedWrapper && !thread?.post?.backstagePostRenderer) {
            const orig = sharedWrapper.originalPost?.backstagePostRenderer || null;
            const origAuthor = orig ? extractRunsText(orig.authorText) : '';
            const origPath = orig?.authorEndpoint?.commandMetadata?.webCommandMetadata?.url || '';
            const origUrl = origPath.startsWith('http')
                ? origPath
                : (origPath ? `https://www.youtube.com${origPath}` : '');
            attachment = {
                type: 'sharedPost',
                authorName: origAuthor,
                authorUrl: origUrl,
                publishedTimeText: orig ? extractRunsText(orig.publishedTimeText) : '',
                bodyText: orig ? extractRunsText(orig.contentText || orig.content) : '',
                nestedAttachment: orig ? extractPostAttachment(orig.backstageAttachment) : null,
            };
        } else {
            attachment = extractPostAttachment(post.backstageAttachment);
        }

        return {
            kind: 'post',
            id: postId,
            snippet: {
                title: titleSnippet,
                channelId,
                channelTitle: authorName,
                channelUrl,
                authorAvatar,
                publishedTimeText,
            },
            statistics: {
                likeCount: likeParsed.value > 0 ? String(likeParsed.value) : undefined,
                likeCountText: likeParsed.text,
                commentCount: String(commentParsed.value),
                commentCountText: commentParsed.text,
                commentCountKnown,
            },
            postDetails: {
                bodyText,
                attachment,
            },
        };
    }

    class LocalScraper {
        constructor() {
            this.reset();
        }

        reset() {
            this._videoId = null;
            this._targetType = 'video';
            this._commentEndpoint = 'next';
            this._apiKey = null;
            this._context = null;
            this._initialContinuation = null;
            this._commentsDisabled = false;
            this._comments = [];
            this._seenIds = new Set();
            this._replyTokens = new Map();
            this._seqCounter = 0;
            this._indexedComments = 0;
            this._aborted = false;
            this._prefetchedNewest = null;
            this._sortedCache = {};
            this._sortedCacheCount = -1;
        }

        stop() {
            this._aborted = true;
        }

        _configureFromYtcfg(ytcfg) {
            this._apiKey = ytcfg.INNERTUBE_API_KEY || null;
            const cfgContext = ytcfg.INNERTUBE_CONTEXT || {};
            const clientVersion = cfgContext.client?.clientVersion || ytcfg.INNERTUBE_CLIENT_VERSION || '2.20260101.00.00';

            this._context = {
                ...cfgContext,
                client: {
                    ...(cfgContext.client || {}),
                    clientName: 'WEB',
                    clientVersion,
                    hl: 'en',
                    gl: 'US',
                },
            };
        }

        async fetchVideoContext(videoId) {
            this.reset();
            this._videoId = videoId;
            this._targetType = 'video';
            this._commentEndpoint = 'next';

            const res = await ytFetch(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en`);
            if (!res.ok) {
                throw new Error(`Failed to fetch YouTube watch page (HTTP ${res.status})`);
            }

            const html = res.text;
            const ytcfg = extractYtcfg(html);
            const playerResponse = extractJsonObject(html, 'var ytInitialPlayerResponse = ')
                || extractJsonObject(html, 'ytInitialPlayerResponse = ');
            const ytInitialData = extractJsonObject(html, 'var ytInitialData = ')
                || extractJsonObject(html, 'ytInitialData = ');

            if (!ytInitialData) {
                throw new Error('Could not parse YouTube watch page metadata.');
            }
            if (!playerResponse?.videoDetails?.videoId) {
                const reason = playerResponse?.playabilityStatus?.reason || 'Video not found or unavailable.';
                throw new Error(reason);
            }

            this._configureFromYtcfg(ytcfg);

            const videoObject = synthesizeVideoObject(videoId, playerResponse, ytInitialData);
            const initialCont = findCommentsContinuationInData(ytInitialData, 'next');
            this._initialContinuation = initialCont?.token || null;
            this._commentEndpoint = initialCont?.endpoint || 'next';
            this._commentsDisabled = !this._initialContinuation;

            return {
                videoObject,
                commentsDisabled: this._commentsDisabled,
                initialContinuation: this._initialContinuation,
            };
        }

        async fetchPostContext(postId) {
            this.reset();
            this._videoId = postId;
            this._targetType = 'post';
            this._commentEndpoint = 'browse';

            const res = await ytFetch(`https://www.youtube.com/post/${encodeURIComponent(postId)}?hl=en`);
            if (!res.ok) {
                throw new Error(`Failed to fetch YouTube post page (HTTP ${res.status})`);
            }

            const html = res.text;
            const ytcfg = extractYtcfg(html);
            const ytInitialData = extractJsonObject(html, 'var ytInitialData = ')
                || extractJsonObject(html, 'ytInitialData = ');

            if (!ytInitialData) {
                throw new Error('Could not parse YouTube Community Post page metadata.');
            }

            this._configureFromYtcfg(ytcfg);

            const postObject = synthesizePostObject(postId, ytInitialData);
            const initialCont = findCommentsContinuationInData(ytInitialData, 'browse');
            this._initialContinuation = initialCont?.token || null;
            this._commentEndpoint = initialCont?.endpoint || 'browse';
            this._commentsDisabled = !this._initialContinuation;

            if (!postObject.statistics.commentCountKnown && this._initialContinuation) {
                try {
                    const resolved = await this.resolveNewestContinuation(this._initialContinuation, this._commentEndpoint);
                    if (resolved && !this._aborted) {
                        this._prefetchedNewest = resolved;
                        if (resolved.commentCount !== null) {
                            postObject.statistics.commentCount = String(resolved.commentCount);
                            postObject.statistics.commentCountText = resolved.commentCountText || resolved.commentCount.toLocaleString();
                            postObject.statistics.commentCountKnown = true;
                        }
                    }
                } catch {
                    // Leave comment count unknown if initial probe fails; full fetch will retry
                }
            }

            return {
                videoObject: postObject,
                commentsDisabled: this._commentsDisabled,
                initialContinuation: this._initialContinuation,
            };
        }

        async postInnerTube(continuation, { endpoint = this._commentEndpoint, ignoreAbort = false } = {}) {
            if (!this._apiKey) {
                throw new Error('Missing InnerTube API key.');
            }
            const route = endpoint === 'browse' ? 'browse' : 'next';
            const url = `https://www.youtube.com/youtubei/v1/${route}?key=${encodeURIComponent(this._apiKey)}`;
            const payload = JSON.stringify({
                context: this._context,
                continuation,
            });

            let lastErr = null;
            for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
                if (!ignoreAbort && this._aborted) {
                    return null;
                }
                try {
                    const res = await ytFetch(url, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: payload,
                    });
                    if (res.ok) {
                        return JSON.parse(res.text);
                    }
                    if (res.status !== 429 && res.status < 500) {
                        throw new Error(`YouTube InnerTube returned HTTP ${res.status}`);
                    }
                    lastErr = new Error(`YouTube InnerTube returned HTTP ${res.status}`);
                } catch (err) {
                    lastErr = err;
                }

                if (attempt < MAX_RETRIES && (ignoreAbort || !this._aborted)) {
                    const backoff = Math.min(4000, 500 * Math.pow(2, attempt));
                    await sleep(backoff);
                }
            }
            throw lastErr || new Error('Failed to fetch comments from YouTube.');
        }

        async resolveNewestContinuation(initialToken, initialEndpoint = this._commentEndpoint) {
            const firstResponse = await this.postInnerTube(initialToken, { endpoint: initialEndpoint });
            if (!firstResponse) {
                return { newestCont: null, initialResponse: null, commentCount: null, commentCountText: '' };
            }

            let commentCount = null;
            let commentCountText = '';
            const headers = findAllByKey(firstResponse, 'commentsHeaderRenderer');
            for (const header of headers) {
                const countStr = extractRunsText(header?.countText) || extractRunsText(header?.commentsCount);
                if (countStr) {
                    const parsed = extractCompactCountFromText(countStr);
                    if (parsed.value > 0 || /^\s*0\b/.test(countStr)) {
                        commentCount = parsed.value;
                        commentCountText = parsed.text || (parsed.value === 0 ? '0' : parsed.value.toLocaleString());
                        break;
                    }
                }
            }

            const sortMenus = findAllByKey(firstResponse, 'sortFilterSubMenuRenderer');
            for (const menu of sortMenus) {
                const items = menu?.subMenuItems;
                if (Array.isArray(items) && items.length > 0) {
                    const newestItem = items.find((it) => /newest/i.test(it?.title || '')) || items[1];
                    const newestCont = extractContinuationFromEndpointObj(newestItem?.serviceEndpoint, initialEndpoint);
                    if (newestCont) {
                        return { newestCont, initialResponse: firstResponse, commentCount, commentCountText };
                    }
                }
            }

            return { newestCont: null, initialResponse: firstResponse, commentCount, commentCountText };
        }

        parseCommentsResponse(data, defaultEndpoint = this._commentEndpoint) {
            const entityMap = buildEntityMap(data);
            const endpoints = [
                ...(Array.isArray(data?.onResponseReceivedEndpoints) ? data.onResponseReceivedEndpoints : []),
                ...(Array.isArray(data?.onResponseReceivedActions) ? data.onResponseReceivedActions : []),
            ];
            if (endpoints.length === 0) {
                return { addedCount: 0, nextCont: null };
            }

            let nextCont = null;
            let addedCount = 0;

            for (const endpoint of endpoints) {
                const items =
                    endpoint?.reloadContinuationItemsCommand?.continuationItems ||
                    endpoint?.appendContinuationItemsAction?.continuationItems;
                if (!Array.isArray(items)) {
                    continue;
                }

                for (const item of items) {
                    const thread = item?.commentThreadRenderer;
                    if (thread) {
                        const viewModel = thread.commentViewModel?.commentViewModel || null;
                        const legacyRenderer = thread.comment?.commentRenderer || null;
                        const parsed = parseCommentFromModelOrRenderer(viewModel, legacyRenderer, entityMap, false);

                        if (parsed && parsed.id && !this._seenIds.has(parsed.id)) {
                            this._seenIds.add(parsed.id);
                            parsed.seqIndex = this._seqCounter++;
                            this._comments.push(parsed);

                            const replyCont = extractReplyContinuation(thread, defaultEndpoint);
                            if (replyCont) {
                                this._replyTokens.set(parsed.id, replyCont);
                            }

                            const indexed = 1 + parsed.totalReplyCount;
                            this._indexedComments += indexed;
                            addedCount += indexed;
                        }
                        continue;
                    }

                    const contTarget = extractContinuationTarget(item, defaultEndpoint);
                    if (contTarget) {
                        nextCont = contTarget;
                    }
                }
            }

            return { addedCount, nextCont };
        }

        async fetchAllComments({ totalExpected = 0, onCommentCount, onProgress, onComplete, onError }) {
            this._aborted = false;
            const startTime = Date.now();
            let expectedTotal = totalExpected;

            try {
                if (!this._initialContinuation) {
                    onComplete({ stoppedEarly: false, totalIndexed: 0, totalThreads: 0 });
                    return;
                }

                const prefetched = this._prefetchedNewest;
                this._prefetchedNewest = null;
                const { newestCont, initialResponse, commentCount } = prefetched
                    || await this.resolveNewestContinuation(
                        this._initialContinuation,
                        this._commentEndpoint
                    );
                if (this._aborted) {
                    onComplete({ stoppedEarly: true, totalIndexed: this._indexedComments, totalThreads: this._comments.length });
                    return;
                }

                if (commentCount !== null && expectedTotal === 0) {
                    expectedTotal = commentCount;
                    if (typeof onCommentCount === 'function') {
                        onCommentCount(commentCount);
                    }
                }

                let nextCont = newestCont;
                if (!nextCont && initialResponse) {
                    const firstParsed = this.parseCommentsResponse(initialResponse, this._commentEndpoint);
                    nextCont = firstParsed.nextCont;
                    onProgress(this._indexedComments, null, expectedTotal);
                }

                while (nextCont && nextCont.token && !this._aborted) {
                    const response = await this.postInnerTube(nextCont.token, { endpoint: nextCont.endpoint });
                    if (!response || this._aborted) {
                        break;
                    }

                    const { nextCont: followingCont } = this.parseCommentsResponse(response, nextCont.endpoint);
                    nextCont = followingCont && followingCont.token !== nextCont.token ? followingCont : null;

                    const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.1);
                    const cps = this._indexedComments / elapsedSec;
                    let etaSeconds = null;
                    if (expectedTotal > this._indexedComments && cps > 0) {
                        etaSeconds = Math.max(0, Math.floor((expectedTotal - this._indexedComments) / cps));
                    }

                    onProgress(this._indexedComments, etaSeconds, expectedTotal);

                    if (nextCont && !this._aborted) {
                        await sleep(PAGE_DELAY_MS);
                    }
                }

                onComplete({
                    stoppedEarly: this._aborted,
                    totalIndexed: this._indexedComments,
                    totalThreads: this._comments.length,
                });
            } catch (err) {
                onError(err);
            }
        }

        _getSortedList(sort) {
            if (this._sortedCacheCount !== this._comments.length) {
                this._sortedCache = {};
                this._sortedCacheCount = this._comments.length;
            }

            if (this._sortedCache[sort]) {
                return this._sortedCache[sort];
            }

            let list;
            if (sort === 'dateNewest') {
                list = this._comments.slice().sort((a, b) => a.seqIndex - b.seqIndex);
            } else if (sort === 'likesMost') {
                list = this._comments.slice().sort((a, b) => (b.likeCount - a.likeCount) || (a.seqIndex - b.seqIndex));
            } else {
                // dateOldest: reverse of newest-first seqIndex
                list = this._comments.slice().sort((a, b) => b.seqIndex - a.seqIndex);
            }

            this._sortedCache[sort] = list;
            return list;
        }

        queryComments({ sort = 'dateOldest', offset = 0, pageSize = 25 }) {
            const safePageSize = Math.min(Math.max(Number(pageSize) || 25, 1), 500);
            const safeOffset = Math.max(Number(offset) || 0, 0);
            const sorted = this._getSortedList(sort);
            const totalCount = sorted.length;
            const items = sorted.slice(safeOffset, safeOffset + safePageSize);

            return {
                reset: safeOffset === 0,
                items,
                showMore: safeOffset + items.length < totalCount,
                subCount: totalCount,
                totalCount,
            };
        }

        hasReplyToken(commentId) {
            return this._replyTokens.has(commentId);
        }

        async fetchReplies(commentId) {
            const initialTarget = this._replyTokens.get(commentId) || null;
            if (!initialTarget || !initialTarget.token) {
                return [];
            }

            const replies = [];
            const seenReplyIds = new Set();
            const seenTokens = new Set([initialTarget.token]);
            const tokenQueue = [initialTarget];

            const enqueueTarget = (target) => {
                if (target && target.token && !seenTokens.has(target.token)) {
                    seenTokens.add(target.token);
                    tokenQueue.push(target);
                }
            };

            const processReplyItem = (item, entityMap, defaultEndpoint) => {
                if (!item || typeof item !== 'object' || replies.length >= MAX_REPLIES) {
                    return;
                }

                const thread = item.commentThreadRenderer;
                if (thread) {
                    const viewModel = thread.commentViewModel?.commentViewModel || thread.commentViewModel || null;
                    const legacyRenderer = thread.comment?.commentRenderer || null;
                    const parsed = parseCommentFromModelOrRenderer(viewModel, legacyRenderer, entityMap, true);
                    if (parsed && parsed.id && !seenReplyIds.has(parsed.id)) {
                        seenReplyIds.add(parsed.id);
                        replies.push(parsed);
                    }

                    const repliesRenderer = thread.replies?.commentRepliesRenderer;
                    if (repliesRenderer) {
                        for (const list of [repliesRenderer.contents, repliesRenderer.subThreads]) {
                            if (!Array.isArray(list)) {
                                continue;
                            }
                            for (const child of list) {
                                processReplyItem(child, entityMap, defaultEndpoint);
                            }
                        }
                        for (const cont of findAllContinuationsInObject(repliesRenderer, defaultEndpoint)) {
                            enqueueTarget(cont);
                        }
                    }
                    return;
                }

                if (item.commentViewModel || item.commentRenderer) {
                    const viewModel = item.commentViewModel?.commentViewModel || item.commentViewModel || null;
                    const legacyRenderer = item.commentRenderer || null;
                    const parsed = parseCommentFromModelOrRenderer(viewModel, legacyRenderer, entityMap, true);
                    if (parsed && parsed.id && !seenReplyIds.has(parsed.id)) {
                        seenReplyIds.add(parsed.id);
                        replies.push(parsed);
                    }
                    return;
                }

                enqueueTarget(extractContinuationTarget(item, defaultEndpoint));
            };

            while (tokenQueue.length > 0 && replies.length < MAX_REPLIES) {
                const currentTarget = tokenQueue.shift();
                const data = await this.postInnerTube(currentTarget.token, {
                    endpoint: currentTarget.endpoint,
                    ignoreAbort: true,
                });
                if (!data) {
                    break;
                }

                const entityMap = buildEntityMap(data);
                const endpoints = [
                    ...(Array.isArray(data?.onResponseReceivedEndpoints) ? data.onResponseReceivedEndpoints : []),
                    ...(Array.isArray(data?.onResponseReceivedActions) ? data.onResponseReceivedActions : []),
                ];

                for (const endpoint of endpoints) {
                    const items =
                        endpoint?.appendContinuationItemsAction?.continuationItems ||
                        endpoint?.reloadContinuationItemsCommand?.continuationItems;
                    if (!Array.isArray(items)) {
                        continue;
                    }

                    for (const item of items) {
                        processReplyItem(item, entityMap, currentTarget.endpoint);
                    }
                }

                if (tokenQueue.length > 0 && replies.length < MAX_REPLIES) {
                    await sleep(PAGE_DELAY_MS);
                }
            }

            return replies;
        }
    }

    function parseDurationMSS(timeSeconds) {
        const safe = Math.max(0, Math.floor(timeSeconds));
        const minutes = Math.floor(safe / 60);
        const seconds = safe % 60;
        return `${minutes}:${seconds < 10 ? '0' : ''}${seconds}`;
    }

    function parseDurationHMMSS(timeSeconds) {
        const safe = Math.max(0, Math.floor(timeSeconds));
        const hours = Math.floor(safe / 3600);
        const minutes = Math.floor(safe / 60) % 60;
        const seconds = safe % 60;
        return `${hours}:${minutes < 10 ? '0' : ''}${minutes}:${seconds < 10 ? '0' : ''}${seconds}`;
    }

    function formatIsoTimestamp(iso, timezone) {
        const date = new Date(iso);
        if (isNaN(date.getTime())) {
            return '<span class="gray">(No date)</span>';
        }
        if (timezone === 'utc') {
            return date.toISOString().substring(0, 19).replace('T', ' ');
        }
        return date.toLocaleString();
    }

    function renderCommentHtml(item, number, options, uploaderId, targetId, isReply = false, targetType = 'video') {
        const contentClass = isReply
            ? (options.showImg ? 'replyContent' : 'replyContentFull')
            : (options.showImg ? 'commentContent' : 'commentContentFull');

        const safeId = escapeHtml(item.id);
        const safeTargetId = escapeHtml(targetId);
        const safeChannelId = escapeHtml(item.authorChannelId);
        const channelUrl = `https://www.youtube.com/channel/${safeChannelId}`;
        const permalink = targetType === 'post'
            ? `https://www.youtube.com/post/${safeTargetId}?lc=${safeId}`
            : `https://www.youtube.com/watch?v=${safeTargetId}&lc=${safeId}`;
        const totalReplyCount = Number(item.totalReplyCount) || 0;

        let replySegment = '';
        if (totalReplyCount > 0 && !isReply) {
            replySegment = `
                <div id="replies-${safeId}" class="commentRepliesDiv">
                    <div class="repliesExpanderCollapsed">
                        <button id="getReplies-${safeId}" class="showHideButton btn btn-link font-weight-bold p-0" type="button">
                            &#x25BC; Load ${totalReplyCount.toLocaleString()} replies
                        </button>
                    </div>
                    <div id="repliesEE-${safeId}" class="repliesExpanderExpanded"></div>
                </div>
            `;
        }

        const likeSegment = item.likeCountText
            ? `<div class="commentFooter"><span class="icon-thumbs-up"></span> ${escapeHtml(item.likeCountText)}</div>`
            : '<div class="commentFooter"></div>';

        const numSegment = number > 0
            ? `<span class="num"><a href="${permalink}" class="noColor">#${number}</a></span>`
            : '';

        let authorClass = 'authorName';
        let opSegment = '';
        if (item.authorChannelId && uploaderId && item.authorChannelId === uploaderId) {
            opSegment = ' class="authorNameCreator"';
            authorClass = 'authorNameOp';
        }

        const pfpSegment = options.showImg
            ? `<a class="channelPfpLink" href="${channelUrl}"><img class="pfp" src="${escapeHtml(item.authorProfileImageUrl)}"></a>`
            : '';

        const timeString = item.publishedAtText || '<span class="gray">(No date)</span>';

        const textSegment = item.textDisplay || !item.imageAttachment
            ? `<div class="commentText" dir="auto">${item.textDisplay}</div>`
            : '';

        let mediaSegment = '';
        if (item.imageAttachment) {
            if (!item.imageAttachment.url) {
                const unavailable = escapeHtml(item.imageAttachment.unavailableText || 'GIF unavailable');
                mediaSegment = `<div class="cv-comment-media-placeholder">[${unavailable}]</div>`;
            } else if (!options.showImg) {
                mediaSegment = '<div class="cv-comment-media-placeholder">[GIF hidden]</div>';
            } else {
                const safeUrl = escapeHtml(item.imageAttachment.url);
                const safeAlt = escapeHtml(item.imageAttachment.alt || 'Comment GIF');
                mediaSegment = `<div class="cv-comment-media">
                    <a class="cv-comment-gif-link" href="${safeUrl}" target="_blank" rel="noopener noreferrer">
                        <img class="cv-comment-gif" src="${safeUrl}" alt="${safeAlt}" loading="lazy">
                    </a>
                </div>`;
            }
        }

        return `${pfpSegment}<div class="${contentClass}">
            <div class="commentHeader">
                <span dir="auto"${opSegment}><a href="${channelUrl}" class="${authorClass}">${item.authorDisplayName}</a></span>
                <span>|</span>
                <span class="timeStamp">
                    <a href="${permalink}" class="noColor">${timeString}</a>
                </span>
                ${numSegment}
            </div>
            ${textSegment}${mediaSegment}
            ${likeSegment}${replySegment}
        </div>`;
    }

    function injectStyles() {
        if (document.getElementById('cv-companion-styles')) {
            return;
        }
        const style = document.createElement('style');
        style.id = 'cv-companion-styles';
        style.textContent = `
            .cv-fallback-wrap {
                margin-top: 0.75rem;
            }
            .cv-sub-option {
                margin-left: 1.25rem;
            }
            .cv-sub-option .custom-control-input:disabled ~ .custom-control-label {
                opacity: 0.55;
                cursor: not-allowed;
            }
            #cv-stop-local-load {
                display: none;
            }
            .cv-local-badge {
                font-size: 0.75rem;
                font-weight: 400;
                text-transform: none;
                opacity: 0.85;
                margin-left: 0.5rem;
                padding: 2px 8px;
                border-radius: 10px;
                border: 1px solid var(--border-color, rgba(0, 0, 0, 0.25));
                background-color: var(--dark-6, rgba(0, 0, 0, 0.06));
                color: var(--text-color, inherit);
                vertical-align: middle;
            }
            .cv-post-container {
                margin-top: 0.75rem;
                padding-top: 0.65rem;
                border-top: 1px solid var(--border-color, rgba(0, 0, 0, 0.15));
            }
            .cv-post-body {
                white-space: pre-wrap;
                word-break: break-word;
                line-height: 1.45;
                font-size: 0.95rem;
            }
            .cv-post-body.cv-collapsed {
                max-height: 8.7rem;
                overflow: hidden;
            }
            .cv-post-toggle {
                padding: 0;
                margin-top: 0.25rem;
                font-size: 0.85rem;
                font-weight: 600;
            }
            .cv-post-attachments {
                margin-top: 0.65rem;
                display: flex;
                flex-direction: column;
                gap: 0.5rem;
            }
            .cv-post-images {
                display: flex;
                flex-wrap: wrap;
                gap: 0.5rem;
            }
            .cv-post-img-link {
                display: inline-block;
                border-radius: 6px;
                overflow: hidden;
                border: 1px solid var(--border-color, rgba(0, 0, 0, 0.15));
                background-color: var(--dark-6, rgba(0, 0, 0, 0.04));
            }
            .cv-post-img {
                display: block;
                max-width: 240px;
                max-height: 220px;
                object-fit: cover;
            }
            .cv-post-poll {
                border: 1px solid var(--border-color, rgba(0, 0, 0, 0.15));
                border-radius: 6px;
                padding: 0.55rem 0.75rem;
                background-color: var(--dark-6, rgba(0, 0, 0, 0.04));
                max-width: 520px;
            }
            .cv-post-poll-option {
                display: flex;
                justify-content: space-between;
                align-items: center;
                gap: 0.75rem;
                padding: 0.3rem 0.5rem;
                margin-bottom: 0.3rem;
                border: 1px solid var(--border-color, rgba(0, 0, 0, 0.12));
                border-radius: 4px;
                font-size: 0.9rem;
            }
            .cv-post-poll-option:last-of-type {
                margin-bottom: 0;
            }
            .cv-post-poll-meta {
                margin-top: 0.35rem;
                font-size: 0.8rem;
                opacity: 0.8;
            }
            .cv-post-embed {
                display: flex;
                align-items: center;
                gap: 0.75rem;
                padding: 0.5rem 0.65rem;
                border: 1px solid var(--border-color, rgba(0, 0, 0, 0.15));
                border-radius: 6px;
                background-color: var(--dark-6, rgba(0, 0, 0, 0.04));
                max-width: 560px;
            }
            .cv-post-embed-thumb {
                width: 120px;
                height: 68px;
                object-fit: cover;
                border-radius: 4px;
                flex-shrink: 0;
            }
            .cv-post-shared {
                padding: 0.6rem 0.75rem;
                border-left: 3px solid var(--border-color, rgba(0, 0, 0, 0.25));
                background-color: var(--dark-6, rgba(0, 0, 0, 0.04));
                border-radius: 4px;
            }
            .cv-post-hidden-media {
                font-size: 0.85rem;
                opacity: 0.75;
                font-style: italic;
            }
            .cv-comment-media {
                margin-top: 0.4rem;
            }
            .cv-comment-gif-link {
                display: inline-block;
                border-radius: 8px;
                overflow: hidden;
                border: 1px solid var(--border-color, rgba(0, 0, 0, 0.15));
                background-color: var(--dark-6, rgba(0, 0, 0, 0.04));
                line-height: 0;
            }
            .cv-comment-gif {
                display: block;
                max-width: 240px;
                max-height: 220px;
                width: auto;
                height: auto;
                object-fit: contain;
            }
            .cv-comment-media-placeholder {
                margin-top: 0.35rem;
                font-size: 0.85rem;
                opacity: 0.75;
                font-style: italic;
            }
        `;
        document.head.appendChild(style);
    }

    function initDomBridge() {
        if (!document.getElementById('videoForm') || !document.getElementById('commentsSection')) {
            return;
        }

        injectStyles();

        const scraper = new LocalScraper();
        let localMode = false;
        let isLoadingLocal = false;
        let isFetchingMeta = false;
        let prefetchedMeta = null;
        const initialUrlParams = new URLSearchParams(globalThis.location.search);
        const initialPostParam = initialUrlParams.get('p') || initialUrlParams.get('lb') || '';
        let lastSubmittedInput = initialPostParam || initialUrlParams.get('v') || '';
        let currentTarget = extractTarget(lastSubmittedInput);
        let currentSort = 'dateOldest';
        let pageSize = Number(document.getElementById('pageSizeSelect')?.value) || 25;
        let commentNum = 0;
        let currentOptions = { timezone: 'local', showImg: true };
        let currentVideoObj = null;
        let storedReplies = {};
        let displayedReplies = new Set();

        const enterIdInput = document.getElementById('enterID');
        if (enterIdInput) {
            enterIdInput.placeholder = 'Video, comment, or Community Post URL';
            enterIdInput.setAttribute('aria-label', 'Video, comment, or Community Post URL');
        }

        function injectOptionsCheckboxes() {
            const noImgEl = document.getElementById('noImg');
            const noImgGroup = noImgEl ? noImgEl.closest('.custom-control') : null;
            const form = noImgGroup ? noImgGroup.parentElement : null;
            if (!form || document.getElementById('cv-force-local-comments')) {
                return;
            }

            const divider = document.createElement('hr');
            divider.className = 'half-dark my-1';

            const forceWrap = document.createElement('div');
            forceWrap.className = 'custom-control custom-checkbox my-1';
            const forceInput = document.createElement('input');
            forceInput.type = 'checkbox';
            forceInput.className = 'custom-control-input';
            forceInput.id = 'cv-force-local-comments';
            const forceLabel = document.createElement('label');
            forceLabel.htmlFor = 'cv-force-local-comments';
            forceLabel.className = 'custom-control-label';
            forceLabel.textContent = 'Force local comments';
            forceWrap.appendChild(forceInput);
            forceWrap.appendChild(forceLabel);

            const bypassWrap = document.createElement('div');
            bypassWrap.className = 'custom-control custom-checkbox my-1 cv-sub-option';
            const bypassInput = document.createElement('input');
            bypassInput.type = 'checkbox';
            bypassInput.className = 'custom-control-input';
            bypassInput.id = 'cv-bypass-server-info';
            bypassInput.disabled = true;
            const bypassLabel = document.createElement('label');
            bypassLabel.htmlFor = 'cv-bypass-server-info';
            bypassLabel.className = 'custom-control-label';
            bypassLabel.textContent = 'Also bypass server for video info';
            bypassWrap.appendChild(bypassInput);
            bypassWrap.appendChild(bypassLabel);

            forceInput.addEventListener('change', () => {
                if (forceInput.checked) {
                    bypassInput.disabled = false;
                } else {
                    bypassInput.checked = false;
                    bypassInput.disabled = true;
                }
            });

            form.appendChild(divider);
            form.appendChild(forceWrap);
            form.appendChild(bypassWrap);
        }

        function isForceLocalComments() {
            return Boolean(document.getElementById('cv-force-local-comments')?.checked);
        }

        function isBypassServerInfo() {
            const force = isForceLocalComments();
            return force && Boolean(document.getElementById('cv-bypass-server-info')?.checked);
        }

        injectOptionsCheckboxes();

        function readUserOptions() {
            const tzChecked = document.querySelector('input[name="timezone"]:checked');
            const noImg = document.getElementById('noImg');
            return {
                timezone: tzChecked ? tzChecked.value : 'local',
                showImg: !(noImg && noImg.checked),
            };
        }

        function resolveCurrentTarget() {
            if (currentTarget) {
                return currentTarget;
            }
            const fromInput = extractTarget(lastSubmittedInput);
            if (fromInput) {
                return fromInput;
            }
            const titleLink = document.getElementById('videoTitle');
            if (titleLink && titleLink.href) {
                return extractTarget(titleLink.href);
            }
            return null;
        }

        function setVideoCardHeader(text) {
            const head = document.querySelector('#videoColumn h5.head');
            if (head) {
                head.textContent = text;
            }
        }

        function clearPostContainer() {
            const existing = document.querySelector('#metadata .cv-post-container');
            if (existing) {
                existing.remove();
            }
        }

        function buildAttachmentHtml(attachment, showImg) {
            if (!attachment) {
                return '';
            }

            if (attachment.type === 'images') {
                const count = attachment.images.length;
                if (!showImg) {
                    return `<div class="cv-post-hidden-media">[${count} ${count === 1 ? 'image' : 'images'} hidden]</div>`;
                }
                const imgs = attachment.images
                    .map((img) => {
                        const safeUrl = escapeHtml(img.url);
                        return `<a class="cv-post-img-link" href="${safeUrl}" target="_blank" rel="noopener noreferrer"><img class="cv-post-img" src="${safeUrl}" alt="Post image"></a>`;
                    })
                    .join('');
                return `<div class="cv-post-images">${imgs}</div>`;
            }

            if (attachment.type === 'poll' || attachment.type === 'quiz') {
                const rows = (attachment.choices || [])
                    .map((choice) => {
                        const mark = attachment.type === 'quiz' && choice.isCorrect ? ' &#x2713;' : '';
                        const stat = choice.votePercentage
                            ? `<span>${escapeHtml(choice.votePercentage)}</span>`
                            : '';
                        return `<div class="cv-post-poll-option"><span>${escapeHtml(choice.text)}${mark}</span>${stat}</div>`;
                    })
                    .join('');
                const total = attachment.totalVotes
                    ? `<div class="cv-post-poll-meta">${escapeHtml(attachment.totalVotes)}</div>`
                    : '';
                return `<div class="cv-post-poll">${rows}${total}</div>`;
            }

            if (attachment.type === 'video' && attachment.videoId) {
                const safeUrl = `https://www.youtube.com/watch?v=${escapeHtml(attachment.videoId)}`;
                const thumb = showImg && attachment.thumbnail
                    ? `<img class="cv-post-embed-thumb" src="${escapeHtml(attachment.thumbnail)}" alt="Video thumbnail">`
                    : '';
                const metaParts = [attachment.channelName, attachment.lengthText].filter(Boolean).map(escapeHtml);
                return `<div class="cv-post-embed">
                    ${thumb}
                    <div>
                        <div><a href="${safeUrl}" target="_blank" rel="noopener noreferrer"><strong>${escapeHtml(attachment.title || attachment.videoId)}</strong></a></div>
                        ${metaParts.length ? `<div class="cv-post-poll-meta">${metaParts.join(' · ')}</div>` : ''}
                    </div>
                </div>`;
            }

            if (attachment.type === 'playlist' && attachment.playlistId) {
                const safeUrl = `https://www.youtube.com/playlist?list=${escapeHtml(attachment.playlistId)}`;
                const thumb = showImg && attachment.thumbnail
                    ? `<img class="cv-post-embed-thumb" src="${escapeHtml(attachment.thumbnail)}" alt="Playlist thumbnail">`
                    : '';
                return `<div class="cv-post-embed">
                    ${thumb}
                    <div>
                        <div><a href="${safeUrl}" target="_blank" rel="noopener noreferrer"><strong>${escapeHtml(attachment.title || 'Playlist')}</strong></a></div>
                        ${attachment.videoCountText ? `<div class="cv-post-poll-meta">${escapeHtml(attachment.videoCountText)}</div>` : ''}
                    </div>
                </div>`;
            }

            if (attachment.type === 'sharedPost') {
                const author = attachment.authorUrl
                    ? `<a href="${escapeHtml(attachment.authorUrl)}" target="_blank" rel="noopener noreferrer"><strong>${escapeHtml(attachment.authorName || 'Original author')}</strong></a>`
                    : `<strong>${escapeHtml(attachment.authorName || 'Original author')}</strong>`;
                const time = attachment.publishedTimeText ? ` <span class="gray">· ${escapeHtml(attachment.publishedTimeText)}</span>` : '';
                const body = attachment.bodyText ? `<div class="cv-post-body mt-1">${formatTextAsHtml(attachment.bodyText)}</div>` : '';
                const nested = attachment.nestedAttachment ? `<div class="mt-2">${buildAttachmentHtml(attachment.nestedAttachment, showImg)}</div>` : '';
                return `<div class="cv-post-shared"><div>${author}${time}</div>${body}${nested}</div>`;
            }

            return '';
        }

        function removeFallbackButtons() {
            document.querySelectorAll('.cv-fallback-wrap').forEach((el) => el.remove());
        }

        function setLocalBadge(visible) {
            const header = document.querySelector('#commentsCol h5.head');
            if (!header) {
                return;
            }
            let badge = header.querySelector('.cv-local-badge');
            if (visible) {
                if (!badge) {
                    badge = document.createElement('span');
                    badge.className = 'cv-local-badge';
                    badge.textContent = 'Loaded locally · approximate dates & likes';
                    header.appendChild(badge);
                }
            } else if (badge) {
                badge.remove();
            }
        }

        function ensureStopButton() {
            const cardBody = document.querySelector('#loadStatus .card-body');
            if (!cardBody) {
                return null;
            }
            let btn = document.getElementById('cv-stop-local-load');
            if (!btn) {
                btn = document.createElement('button');
                btn.id = 'cv-stop-local-load';
                btn.type = 'button';
                btn.className = 'btn btn-primary mt-2';
                btn.textContent = 'Stop & view loaded comments';
                btn.addEventListener('click', () => {
                    btn.disabled = true;
                    btn.textContent = 'Stopping...';
                    scraper.stop();
                });
                cardBody.appendChild(btn);
            }
            return btn;
        }

        function renderVideoMetadata(videoObj, options, commentsDisabled) {
            document.getElementById('intro').style.display = 'none';
            setVideoCardHeader('Video');
            clearPostContainer();
            document.getElementById('viewcount').style.display = '';

            const thumbCol = document.getElementById('thumbCol');
            const thumb = document.getElementById('thumb');
            if (options.showImg) {
                thumb.src = videoObj.snippet.thumbnails.medium.url;
                thumbCol.style.display = '';
            } else {
                thumbCol.style.display = 'none';
            }

            const titleEl = document.getElementById('videoTitle');
            titleEl.textContent = videoObj.snippet.title;
            titleEl.href = `https://www.youtube.com/watch?v=${videoObj.id}`;

            const uploaderEl = document.getElementById('uploader');
            uploaderEl.textContent = videoObj.snippet.channelTitle;
            uploaderEl.href = `https://www.youtube.com/channel/${videoObj.snippet.channelId}`;

            let ratingsSec = '';
            if (typeof videoObj.statistics.likeCount === 'undefined') {
                ratingsSec = '<span class="icon-thumbs-up"></span> <span class="gray">Ratings have been hidden.</span>';
            } else {
                ratingsSec = `<span class="icon-thumbs-up"></span> ~${Number(videoObj.statistics.likeCount).toLocaleString()}`;
            }
            document.getElementById('ratings').innerHTML = ratingsSec;

            const liveState = videoObj.snippet.liveBroadcastContent;
            const viewCount = Number(videoObj.statistics.viewCount) || 0;
            let viewcountSec = '<span class="icon-eye"></span> ';
            let timestampSec = `<b><span class="icon-calendar"></span> Published:</b> ${formatIsoTimestamp(videoObj.snippet.publishedAt, options.timezone)}`;

            if (liveState === 'live' && videoObj.liveStreamingDetails) {
                const startTime = new Date(videoObj.liveStreamingDetails.actualStartTime);
                const duration = Math.floor((Date.now() - startTime.getTime()) / 1000);
                viewcountSec += `<span class="red">${viewCount.toLocaleString()} watching now</span>`;
                timestampSec += `<br><span class="icon-clock"></span> <b>Stream start time:</b> ${formatIsoTimestamp(startTime.toISOString(), options.timezone)} (Elapsed: ${parseDurationHMMSS(duration)})`;
            } else if (liveState === 'upcoming' && videoObj.liveStreamingDetails) {
                viewcountSec += '<span class="red">Upcoming live stream</span>';
                timestampSec += `<br><span class="icon-clock"></span> <b>Scheduled start time:</b> ${formatIsoTimestamp(videoObj.liveStreamingDetails.scheduledStartTime, options.timezone)}`;
            } else {
                viewcountSec += `${viewCount.toLocaleString()} views`;
            }

            document.getElementById('viewcount').innerHTML = viewcountSec;
            document.getElementById('vidTimestamp').innerHTML = timestampSec;

            const commentCount = Number(videoObj.statistics.commentCount) || 0;
            document.getElementById('commentInfo').innerHTML = commentsDisabled
                ? '<span class="icon-comment"></span>&nbsp;<span class="gray">Comments are disabled.</span>'
                : `<span class="icon-comment"></span>&nbsp;${commentCount > 0 ? commentCount.toLocaleString() : 'Unknown'} comments`;

            document.getElementById('info').style.display = 'block';
            document.getElementById('videoColumn').style.display = 'block';
        }

        function renderPostMetadata(postObj, options, commentsDisabled) {
            document.getElementById('intro').style.display = 'none';
            setVideoCardHeader('Community Post');
            clearPostContainer();

            document.getElementById('thumbCol').style.display = 'none';
            const viewcountEl = document.getElementById('viewcount');
            viewcountEl.style.display = 'none';
            viewcountEl.textContent = '';

            const titleEl = document.getElementById('videoTitle');
            titleEl.textContent = postObj.snippet.title;
            titleEl.href = `https://www.youtube.com/post/${postObj.id}`;

            const uploaderEl = document.getElementById('uploader');
            uploaderEl.textContent = postObj.snippet.channelTitle;
            uploaderEl.href = postObj.snippet.channelUrl
                || `https://www.youtube.com/channel/${postObj.snippet.channelId}`;

            let ratingsSec = '<span class="icon-thumbs-up"></span> <span class="gray">Ratings unavailable.</span>';
            if (postObj.statistics.likeCountText) {
                ratingsSec = `<span class="icon-thumbs-up"></span> ${escapeHtml(postObj.statistics.likeCountText)}`;
            } else if (typeof postObj.statistics.likeCount !== 'undefined') {
                ratingsSec = `<span class="icon-thumbs-up"></span> ~${Number(postObj.statistics.likeCount).toLocaleString()}`;
            }
            document.getElementById('ratings').innerHTML = ratingsSec;

            const postedText = postObj.snippet.publishedTimeText
                ? escapeHtml(postObj.snippet.publishedTimeText)
                : '<span class="gray">(No date)</span>';
            document.getElementById('vidTimestamp').innerHTML = `<b><span class="icon-calendar"></span> Posted:</b> ${postedText}`;

            const commentCount = Number(postObj.statistics.commentCount) || 0;
            const commentKnown = Boolean(postObj.statistics.commentCountKnown) || commentCount > 0;
            const commentLabel = postObj.statistics.commentCountText || commentCount.toLocaleString();
            document.getElementById('commentInfo').innerHTML = commentsDisabled
                ? '<span class="icon-comment"></span>&nbsp;<span class="gray">Comments are disabled.</span>'
                : `<span class="icon-comment"></span>&nbsp;${commentKnown ? escapeHtml(commentLabel) : 'Unknown'} comments`;

            const metadataEl = document.getElementById('metadata');
            const bodyText = postObj.postDetails?.bodyText || '';
            const attachment = postObj.postDetails?.attachment || null;
            const attachmentHtml = buildAttachmentHtml(attachment, options.showImg);

            if (metadataEl && (bodyText || attachmentHtml)) {
                const container = document.createElement('div');
                container.className = 'cv-post-container';

                if (bodyText) {
                    const isLong = bodyText.length > 400 || bodyText.split(/\r?\n/).length > 6;
                    const bodyDiv = document.createElement('div');
                    bodyDiv.className = isLong ? 'cv-post-body cv-collapsed' : 'cv-post-body';
                    bodyDiv.innerHTML = formatTextAsHtml(bodyText);
                    container.appendChild(bodyDiv);

                    if (isLong) {
                        const toggleBtn = document.createElement('button');
                        toggleBtn.type = 'button';
                        toggleBtn.className = 'btn btn-link cv-post-toggle';
                        toggleBtn.textContent = 'Show more';
                        toggleBtn.addEventListener('click', () => {
                            const collapsed = bodyDiv.classList.toggle('cv-collapsed');
                            toggleBtn.textContent = collapsed ? 'Show more' : 'Show less';
                        });
                        container.appendChild(toggleBtn);
                    }
                }

                if (attachmentHtml) {
                    const attDiv = document.createElement('div');
                    attDiv.className = 'cv-post-attachments';
                    attDiv.innerHTML = attachmentHtml;
                    container.appendChild(attDiv);
                }

                metadataEl.appendChild(container);
            }

            document.getElementById('info').style.display = 'block';
            document.getElementById('videoColumn').style.display = 'block';
        }

        function renderMetadataForTarget(metaObj, options, commentsDisabled) {
            if (metaObj?.kind === 'post') {
                renderPostMetadata(metaObj, options, commentsDisabled);
            } else {
                renderVideoMetadata(metaObj, options, commentsDisabled);
            }
        }

        function updateProgressUI(count, etaSeconds, totalExpected) {
            const progressGreen = document.getElementById('progressGreen');
            const loadPercentage = document.getElementById('loadPercentage');
            const loadEta = document.getElementById('loadEta');
            const loadCount = document.getElementById('loadCount');

            if (totalExpected > 0) {
                const precision = Math.max(0, Math.floor(Math.log10(totalExpected)) - 3);
                const pct = `${Math.min(100, (count / totalExpected) * 100).toFixed(precision)}%`;
                progressGreen.style.width = pct;
                progressGreen.setAttribute('aria-valuenow', pct);
                loadPercentage.textContent = pct;
                document.title = `${pct} complete | YouTube Comment Viewer`;
                loadEta.textContent = etaSeconds !== null ? `~${parseDurationMSS(etaSeconds)} remaining` : '';
                loadCount.textContent = `(${count.toLocaleString()} / ${totalExpected.toLocaleString()} comments indexed)`;
            } else {
                progressGreen.style.width = '0%';
                loadPercentage.textContent = 'Loading...';
                loadEta.textContent = '';
                loadCount.textContent = `(${count.toLocaleString()} comments indexed)`;
                document.title = `${count.toLocaleString()} comments | YouTube Comment Viewer`;
            }
        }

        function showNote(htmlText) {
            document.getElementById('noteColumn').style.display = 'block';
            document.getElementById('limitMessage').innerHTML = htmlText;
        }

        function renderLocalPage({ reset }) {
            const offset = reset ? 0 : commentNum;
            const result = scraper.queryComments({
                sort: currentSort,
                offset,
                pageSize,
            });

            const commentsSection = document.getElementById('commentsSection');
            if (result.reset) {
                commentNum = 0;
                storedReplies = {};
                displayedReplies = new Set();
                commentsSection.textContent = '';
                document.getElementById('subCount').textContent = result.subCount.toLocaleString();
                document.getElementById('totalCount').textContent = result.totalCount.toLocaleString();
                document.getElementById('resetGroup').style.display = 'none';
            }

            const paddingX = currentOptions.showImg ? '2' : '3';
            const targetType = currentVideoObj?.kind === 'post' ? 'post' : 'video';
            let addHtml = '';
            for (const item of result.items) {
                commentNum++;
                addHtml += `<li class="list-group-item comment py-2 px-${paddingX}">`
                    + renderCommentHtml(
                        item,
                        commentNum,
                        currentOptions,
                        currentVideoObj.snippet.channelId,
                        currentVideoObj.id,
                        false,
                        targetType
                    )
                    + '</li>';
            }
            commentsSection.insertAdjacentHTML('beforeend', addHtml);

            document.getElementById('showMoreDiv').style.display = result.showMore ? 'block' : 'none';
            const showMoreBtn = document.getElementById('showMoreBtn');
            showMoreBtn.textContent = 'Show more comments...';
            showMoreBtn.disabled = false;
        }

        function populateLocalReplies(commentId) {
            const replies = storedReplies[commentId] || [];
            const targetType = currentVideoObj?.kind === 'post' ? 'post' : 'video';
            let html = '';
            for (let i = 0; i < replies.length; i++) {
                html += '<div class="mt-2">'
                    + renderCommentHtml(
                        replies[i],
                        i + 1,
                        currentOptions,
                        currentVideoObj.snippet.channelId,
                        currentVideoObj.id,
                        true,
                        targetType
                    )
                    + '</div>';
            }
            const container = document.getElementById(`repliesEE-${commentId}`);
            if (container) {
                container.innerHTML = html;
                container.style.display = 'block';
            }
            displayedReplies.add(commentId);
            const btn = document.getElementById(`getReplies-${commentId}`);
            if (btn) {
                btn.textContent = `\u25B2 Hide ${replies.length} replies`;
                btn.disabled = false;
            }
        }

        async function handleLocalRepliesButton(button) {
            const commentId = button.id.substring(11);
            if (storedReplies[commentId]) {
                const container = document.getElementById(`repliesEE-${commentId}`);
                if (displayedReplies.has(commentId)) {
                    container.style.display = 'none';
                    button.textContent = `\u25BC Show ${storedReplies[commentId].length} replies`;
                    displayedReplies.delete(commentId);
                } else {
                    container.style.display = 'block';
                    button.textContent = `\u25B2 Hide ${storedReplies[commentId].length} replies`;
                    displayedReplies.add(commentId);
                }
                return;
            }

            button.disabled = true;
            button.textContent = 'Loading...';
            try {
                const replies = await scraper.fetchReplies(commentId);
                if (replies.length === 0) {
                    console.warn('[Companion] No replies returned for comment', commentId, {
                        hasToken: scraper.hasReplyToken(commentId),
                    });
                    button.disabled = false;
                    button.textContent = 'No replies found (retry)';
                    return;
                }
                storedReplies[commentId] = replies;
                populateLocalReplies(commentId);
            } catch (err) {
                button.disabled = false;
                button.textContent = 'Failed to load replies (retry)';
                console.error('[Companion] Reply fetch error:', err);
            }
        }

        async function startLocalLoad(targetInput) {
            const target = typeof targetInput === 'string'
                ? { type: 'video', id: targetInput }
                : targetInput;
            if (!target || !target.id || isLoadingLocal) {
                return;
            }
            currentTarget = target;
            isLoadingLocal = true;
            localMode = true;
            currentOptions = readUserOptions();
            currentSort = 'dateOldest';
            pageSize = Number(document.getElementById('pageSizeSelect')?.value) || 25;
            commentNum = 0;

            removeFallbackButtons();
            document.getElementById('chooseLoad').style.display = 'none';
            document.getElementById('linkedColumn').style.display = 'none';
            document.getElementById('filter').style.display = 'none';
            document.getElementById('statsColumn').style.display = 'none';
            document.getElementById('showMoreDiv').style.display = 'none';
            document.getElementById('commentsCol').style.display = 'none';
            document.getElementById('sortLoaded').style.display = 'none';
            document.getElementById('commentsSection').textContent = '';
            document.getElementById('noteColumn').style.display = 'none';
            document.getElementById('limitMessage').textContent = '';

            document.querySelectorAll('.sendSort').forEach((btn) => {
                btn.disabled = btn.id === 'b_dateOldest';
            });

            document.getElementById('loadPercentage').textContent = 'Initializing...';
            document.getElementById('loadEta').textContent = '';
            document.getElementById('loadCount').textContent = '--';
            document.getElementById('progressGreen').style.width = '0%';
            document.getElementById('loadStatus').style.display = 'block';

            const stopBtn = ensureStopButton();
            if (stopBtn) {
                stopBtn.disabled = false;
                stopBtn.textContent = 'Stop & view loaded comments';
                stopBtn.style.display = 'inline-block';
            }

            const msgEl = document.getElementById('message');
            if (msgEl) {
                msgEl.textContent = '\u00A0';
            }

            try {
                let videoObject;
                let commentsDisabled;
                if (
                    prefetchedMeta &&
                    prefetchedMeta.targetType === target.type &&
                    prefetchedMeta.targetId === target.id
                ) {
                    videoObject = prefetchedMeta.videoObject;
                    commentsDisabled = prefetchedMeta.commentsDisabled;
                    prefetchedMeta = null;
                } else if (target.type === 'post') {
                    ({ videoObject, commentsDisabled } = await scraper.fetchPostContext(target.id));
                } else {
                    ({ videoObject, commentsDisabled } = await scraper.fetchVideoContext(target.id));
                }
                currentVideoObj = videoObject;

                const videoColVisible = document.getElementById('videoColumn').style.display === 'block';
                if (!videoColVisible) {
                    renderMetadataForTarget(videoObject, currentOptions, commentsDisabled);
                }

                if (commentsDisabled) {
                    document.getElementById('loadStatus').style.display = 'none';
                    if (stopBtn) {
                        stopBtn.style.display = 'none';
                    }
                    showNote(target.type === 'post' ? 'Comments are disabled on this post.' : 'Comments are disabled on this video.');
                    isLoadingLocal = false;
                    return;
                }

                let totalExpected = Number(videoObject.statistics.commentCount) || 0;
                const hadLinked = hasLinkedComment(lastSubmittedInput);

                await scraper.fetchAllComments({
                    totalExpected,
                    onCommentCount(resolvedCount) {
                        totalExpected = resolvedCount;
                        videoObject.statistics.commentCount = String(resolvedCount);
                        videoObject.statistics.commentCountKnown = true;
                        document.getElementById('commentInfo').innerHTML =
                            `<span class="icon-comment"></span>&nbsp;${resolvedCount.toLocaleString()} comments`;
                    },
                    onProgress(count, etaSeconds, resolvedTotal) {
                        updateProgressUI(count, etaSeconds, resolvedTotal ?? totalExpected);
                    },
                    onComplete({ stoppedEarly, totalIndexed, totalThreads }) {
                        document.getElementById('loadStatus').style.display = 'none';
                        if (stopBtn) {
                            stopBtn.style.display = 'none';
                        }
                        document.title = 'YouTube Comment Viewer';

                        if (totalThreads === 0) {
                            showNote(
                                stoppedEarly
                                    ? 'Stopped early before any comments were loaded.'
                                    : (target.type === 'post'
                                        ? 'This post does not have any comments.'
                                        : 'This video does not have any comments.')
                            );
                            isLoadingLocal = false;
                            return;
                        }

                        document.getElementById('commentsCol').style.display = 'block';
                        document.getElementById('sortLoaded').style.display = 'block';
                        document.getElementById('filter').style.display = 'none';
                        document.getElementById('statsColumn').style.display = 'none';
                        setLocalBadge(true);

                        renderLocalPage({ reset: true });

                        let note = `Loaded locally via Companion (${totalIndexed.toLocaleString()} comments indexed; approximate dates & likes; replies may not be sorted by date; graph and date filter unavailable).`;
                        if (stoppedEarly) {
                            note += ' Stopped early.';
                        }
                        if (hadLinked) {
                            note += ' Linked comment (?lc=) highlighting is not supported in local mode.';
                        }
                        showNote(escapeHtml(note));
                        isLoadingLocal = false;
                    },
                    onError(err) {
                        document.getElementById('loadStatus').style.display = 'none';
                        if (stopBtn) {
                            stopBtn.style.display = 'none';
                        }
                        document.title = 'YouTube Comment Viewer';
                        showNote(`Local companion error: ${escapeHtml(err.message || String(err))}`);
                        isLoadingLocal = false;
                    },
                });
            } catch (err) {
                document.getElementById('loadStatus').style.display = 'none';
                if (stopBtn) {
                    stopBtn.style.display = 'none';
                }
                document.title = 'YouTube Comment Viewer';
                showNote(`Local companion error: ${escapeHtml(err.message || String(err))}`);
                isLoadingLocal = false;
            }
        }

        function injectFallbackButton(containerEl, afterEl, labelText) {
            if (!containerEl || isLoadingLocal) {
                return;
            }
            const target = resolveCurrentTarget();
            if (!target) {
                return;
            }

            removeFallbackButtons();

            const wrap = document.createElement('div');
            wrap.className = 'cv-fallback-wrap';

            const btn = document.createElement('button');
            btn.id = 'cv-load-local-btn';
            btn.type = 'button';
            btn.className = 'btn btn-primary mt-2';
            btn.textContent = labelText;
            btn.addEventListener('click', () => startLocalLoad(target));

            wrap.appendChild(btn);
            if (afterEl && afterEl.parentNode === containerEl) {
                afterEl.insertAdjacentElement('afterend', wrap);
            } else {
                containerEl.appendChild(wrap);
            }
        }

        function checkBlockMessages() {
            if (localMode || isLoadingLocal) {
                return;
            }

            const limitMsg = document.getElementById('limitMessage');
            const limitText = limitMsg ? limitMsg.textContent : '';
            if (
                limitText.includes('are not currently supported') ||
                limitText.includes('disabled for the rest') ||
                limitText.includes('Quota exceeded.')
            ) {
                const noteBody = document.querySelector('#noteColumn .card-body');
                injectFallbackButton(noteBody, limitMsg, 'Load comments locally (via Companion)');
                return;
            }

            const msgEl = document.getElementById('message');
            const msgText = msgEl ? msgEl.textContent : '';
            if (msgText.includes('Quota exceeded.')) {
                const enterVideo = document.getElementById('enterVideo');
                injectFallbackButton(enterVideo, msgEl, 'Load video & comments locally (via Companion)');
            }
        }

        function syncChooseLoadButton() {
            const chooseLoad = document.getElementById('chooseLoad');
            const submitAll = document.getElementById('submitAll');
            if (!chooseLoad || !submitAll) {
                return;
            }
            if (chooseLoad.style.display === 'block' && (isForceLocalComments() || currentTarget?.type === 'post')) {
                submitAll.textContent = 'Load all comments (via Companion)';
            }
        }

        async function handleLocalMetaSubmit(inputVal, forcedTarget = null) {
            if (isFetchingMeta || isLoadingLocal) {
                return;
            }
            const msgEl = document.getElementById('message');
            const target = forcedTarget || extractTarget(inputVal);
            if (!target) {
                if (msgEl) {
                    msgEl.textContent = 'Invalid video or Community Post link or ID.';
                    msgEl.style.color = '#A00';
                }
                return;
            }

            currentTarget = target;
            isFetchingMeta = true;
            prefetchedMeta = null;
            if (msgEl) {
                msgEl.textContent = 'Working...';
                msgEl.style.color = '#666';
            }

            try {
                currentOptions = readUserOptions();
                const { videoObject, commentsDisabled } = target.type === 'post'
                    ? await scraper.fetchPostContext(target.id)
                    : await scraper.fetchVideoContext(target.id);
                prefetchedMeta = {
                    targetType: target.type,
                    targetId: target.id,
                    videoObject,
                    commentsDisabled,
                };
                currentVideoObj = videoObject;

                if (msgEl) {
                    msgEl.textContent = '\u00A0';
                }
                renderMetadataForTarget(videoObject, currentOptions, commentsDisabled);

                const chooseLoad = document.getElementById('chooseLoad');
                const submitAll = document.getElementById('submitAll');
                if (!commentsDisabled && chooseLoad && submitAll) {
                    submitAll.textContent = 'Load all comments (via Companion)';
                    chooseLoad.style.display = 'block';
                }
            } catch (err) {
                if (msgEl) {
                    msgEl.textContent = `Local companion error: ${err.message || String(err)}`;
                    msgEl.style.color = '#A00';
                }
            } finally {
                isFetchingMeta = false;
            }
        }

        // Capture submitted video or Community Post input before main.js clears #enterID
        document.addEventListener('submit', (event) => {
            if (event.target && event.target.id === 'videoForm') {
                const enterId = document.getElementById('enterID');
                if (enterId && enterId.value.trim()) {
                    const submitted = enterId.value.trim();
                    lastSubmittedInput = submitted;
                    const postId = extractPostId(submitted);
                    currentTarget = postId
                        ? { type: 'post', id: postId }
                        : extractTarget(submitted);
                    localMode = false;
                    prefetchedMeta = null;
                    setLocalBadge(false);
                    removeFallbackButtons();

                    if (postId) {
                        event.preventDefault();
                        event.stopPropagation();
                        enterId.value = '';
                        handleLocalMetaSubmit(submitted, { type: 'post', id: postId });
                    } else if (isBypassServerInfo()) {
                        event.preventDefault();
                        event.stopPropagation();
                        enterId.value = '';
                        handleLocalMetaSubmit(submitted);
                    }
                }
            }
        }, true);

        // Capture-phase interception for Load All (posts or forced local), Sort, Show More, Page Size, and Replies
        document.addEventListener('click', (event) => {
            const targetEl = event.target instanceof Element ? event.target : null;
            if (!targetEl) {
                return;
            }

            if (targetEl.closest('#submitAll') && !isLoadingLocal) {
                const target = resolveCurrentTarget();
                if (target && (target.type === 'post' || isForceLocalComments())) {
                    event.preventDefault();
                    event.stopPropagation();
                    startLocalLoad(target);
                    return;
                }
            }

            if (!localMode) {
                return;
            }

            const sortBtn = targetEl.closest('#sortLoaded .sendSort');
            if (sortBtn) {
                event.preventDefault();
                event.stopPropagation();
                document.querySelectorAll('#sortLoaded .sendSort').forEach((btn) => {
                    btn.disabled = btn.id === sortBtn.id;
                });
                currentSort = sortBtn.id.substring(2);
                renderLocalPage({ reset: true });
                return;
            }

            if (targetEl.closest('#showMoreBtn')) {
                event.preventDefault();
                event.stopPropagation();
                const btn = document.getElementById('showMoreBtn');
                btn.disabled = true;
                btn.textContent = 'Loading...';
                renderLocalPage({ reset: false });
                return;
            }

            const replyBtn = targetEl.closest('#commentsSection .showHideButton');
            if (replyBtn) {
                event.preventDefault();
                event.stopPropagation();
                handleLocalRepliesButton(replyBtn);
            }
        }, true);

        document.addEventListener('change', (event) => {
            if (!localMode) {
                return;
            }
            if (event.target && event.target.id === 'pageSizeSelect') {
                event.stopPropagation();
                pageSize = Number(event.target.value) || 25;
                renderLocalPage({ reset: true });
            }
        }, true);

        const observer = new MutationObserver(() => {
            checkBlockMessages();
            syncChooseLoadButton();
        });
        const limitMsgEl = document.getElementById('limitMessage');
        const msgEl = document.getElementById('message');
        const chooseLoadEl = document.getElementById('chooseLoad');
        if (limitMsgEl) {
            observer.observe(limitMsgEl, { childList: true, characterData: true, subtree: true });
        }
        if (msgEl) {
            observer.observe(msgEl, { childList: true, characterData: true, subtree: true });
        }
        if (chooseLoadEl) {
            observer.observe(chooseLoadEl, { attributes: true, attributeFilter: ['style'] });
        }

        checkBlockMessages();
        syncChooseLoadButton();

        if (initialPostParam) {
            const deepPostId = extractPostId(initialPostParam);
            if (deepPostId) {
                handleLocalMetaSubmit(initialPostParam, { type: 'post', id: deepPostId });
            }
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initDomBridge);
    } else {
        initDomBridge();
    }
})();
