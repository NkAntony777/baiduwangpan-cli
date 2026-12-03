// lib/paths.js — bdp 的目录布局（**唯一事实来源**）
//
// 为什么要有这个文件（第二批第 13 条）：
//   此前三个环境变量各管一块、语义互相打架：
//     BDP_CONFIG_DIR → 只管配置（lib/config.js）
//     BDP_HOME       → 只管索引（lib/index-store.js）
//     BDP_CACHE_DIR  → 只管缓存（lib/group.js、bin/bdp.js）
//   于是「我把 BDP_HOME 指到 D 盘」并不会把缓存带走；
//   「我把 BDP_CONFIG_DIR 指到 D 盘」也不会把缓存带走 ——
//   缓存仍然写在 C 盘的 ~/.bdp/cache。用户以为隔离了，其实没有。
//
// 现在的口径（**优先级从高到低**）：
//   ① BDP_CONFIG_DIR —— 配置目录（config.json / engine/ / browser-profiles/）
//      未设置时 = 用户主目录下的 .bdp（历史默认，不变）
//   ② BDP_HOME —— **数据根**（索引等派生数据都落在这里）
//      未设置时 = BDP_CONFIG_DIR；再未设置 = ~/.bdp
//   ③ BDP_CACHE_DIR —— 缓存目录
//      未设置时 = <数据根>/cache
//
// 一句话记忆：**BDP_CONFIG_DIR 指「配置」，BDP_HOME 指「数据」，BDP_CACHE_DIR 指「缓存」**；
// 后者未设置时各自落在前者的规则里，绝不各写各的。
//
// 全部函数**动态求值**（每次读 process.env）——
// 测试与部分调用方会在 require **之后**才改环境变量，
// 固化成模块级常量会让「脱敏读的」与「真正用的」变成两个目录。

"use strict";

const os = require("os");
const path = require("path");

/** 默认数据根（三个环境变量都没设时的落点）——历史行为，保持不变。 */
function defaultHomeDir() {
  return path.join(os.homedir(), ".bdp");
}

/**
 * 配置目录：BDP_CONFIG_DIR > ~/.bdp
 * @param {object} [env] 默认 process.env
 */
function configDir(env) {
  const e = env || process.env;
  const v = String(e.BDP_CONFIG_DIR || "").trim();
  if (v) return path.resolve(v);
  // BDP_CONFIG_DIR 未设时回落到数据根 —— 于是「把 BDP_HOME 指到 D 盘」
  // 会把配置也一起带走（此前配置恒在 ~/.bdp，与索引/缓存各走各的）。
  const home = String(e.BDP_HOME || "").trim();
  if (home) return path.resolve(home);
  return defaultHomeDir();
}

/**
 * 数据根：BDP_HOME > BDP_CONFIG_DIR > ~/.bdp
 * @param {object} [env] 默认 process.env
 */
function homeDir(env) {
  const e = env || process.env;
  const v = String(e.BDP_HOME || "").trim();
  if (v) return path.resolve(v);
  const cfg = String(e.BDP_CONFIG_DIR || "").trim();
  if (cfg) return path.resolve(cfg);
  return defaultHomeDir();
}

/**
 * 缓存目录：BDP_CACHE_DIR > <数据根>/cache
 * @param {object} [env] 默认 process.env
 */
function cacheDir(env) {
  const e = env || process.env;
  const v = String(e.BDP_CACHE_DIR || "").trim();
  if (v) return path.resolve(v);
  return path.join(homeDir(e), "cache");
}

/**
 * 索引目录：<数据根>/index
 * @param {object} [env] 默认 process.env
 */
function indexDir(env) {
  return path.join(homeDir(env), "index");
}

/** 配置文件路径：<配置目录>/config.json */
function configFile(env) {
  return path.join(configDir(env), "config.json");
}

module.exports = {
  defaultHomeDir,
  configDir,
  homeDir,
  cacheDir,
  indexDir,
  configFile,
};
