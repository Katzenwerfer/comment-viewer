// ==UserScript==
// @name        YouTube Comment Viewer Companion
// @namespace   https://github.com/sameerdash2/comment-viewer
// @version     1.0.0
// @description Fallback client-side YouTube comment loader for commentviewer.com when server limits or quota are hit.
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
        { method: 'POST', pattern: /^https:\/\/www\.youtube\.com\/youtubei\/v1\/next(\?|$)/ },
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

    function extractVideoId(input) {
        if (!input || typeof input !== 'string') {
            return null;
        }
        const trimmed = input.trim().substring(0, 255);
        const videoIdPattern = /(?:v=|youtu\.be\/|shorts\/|live\/)([\w-]{11})/;
        const match = videoIdPattern.exec(trimmed) ?? /([\w-]{11})$/.exec(trimmed);
        return match ? match[1] : null;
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

    // Exported internals placeholder for upcoming scraper/UI layers
    void PAGE_DELAY_MS;
    void MAX_RETRIES;
    void MAX_REPLIES;
    void sleep;
    void formatTextAsHtml;
    void extractVideoId;
    void hasLinkedComment;
    void ytFetch;
})();
