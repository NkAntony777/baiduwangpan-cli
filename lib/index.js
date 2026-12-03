const pan = require("./pan");
const group = require("./group");
const config = require("./config");
const pcsExtra = require("./pcs-extra");
const nameMatch = require("./name-match");
// paths / guard 是第二批新增的两个基础模块：
//   paths —— 目录布局的唯一事实来源（BDP_CONFIG_DIR / BDP_HOME / BDP_CACHE_DIR）；
//   guard —— 安全护栏（删根拒绝、敏感本地路径、用户正则回溯防护）。
// 库使用者若要自己拼路径 / 做自己的写操作守卫，直接复用这两个，别另写一套。
const paths = require("./paths");
const guard = require("./guard");

module.exports = { pan, group, config, pcsExtra, nameMatch, paths, guard };
