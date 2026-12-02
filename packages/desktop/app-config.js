"use strict";

const defaults = require("./app-defaults.json");

function cleanUrl(value, fallback) {
  if (typeof value !== "string" || !value.trim()) return fallback;
  return value.trim().replace(/\/+$/, "");
}

/** 服务端来源。环境变量优先，单一默认值来自 config/defaults.json。 */
function apiOrigin(env = process.env) {
  return cleanUrl(env.HEMING_API_ORIGIN || env.HEMING_WEB_URL, defaults.apiOrigin);
}

function updateUrl(env = process.env) {
  return cleanUrl(env.HEMING_UPDATE_URL || env.HEMING_UPDATE_FEED, defaults.updateUrl);
}

function moduleFeed(env = process.env) {
  return cleanUrl(env.HEMING_MODULE_FEED, defaults.moduleFeed);
}

module.exports = { DEFAULTS: defaults, apiOrigin, updateUrl, moduleFeed };
