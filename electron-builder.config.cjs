// 打包配置：只打包构建产物（main/preload 已把依赖全部 bundle 进去），不带 node_modules。
module.exports = {
  appId: "com.mino.hcode",
  productName: "HCode",
  protocols: [{ name: "HCode", schemes: ["hcode"] }],
  directories: { output: "release", buildResources: "resources" },
  files: ["out/**/*", "!out/**/*.map", "!out/test/**", "!out/cli/**", "package.json", "docs/pi-ai-LICENSE.txt"],
  // Harness 在独立进程中安装本地目录，插件必须随应用放在 ASAR 外面。
  extraResources: [
    { from: "out/cli/hcode.mjs", to: "bin/hcode.mjs" },
    { from: "scripts/bin/hcode", to: "bin/hcode" },
    {
      from: "plugins/hcode-harness",
      to: "plugins/hcode-harness",
      filter: ["package.json", ...require("./plugins/hcode-harness/package.json").files],
    },
  ],
  asar: true,
  asarUnpack: ["out/native/hcode-direct", "out/native/*.dylib", "out/native/validation-shell.sh", "node_modules/node-pty/**/*"],
  npmRebuild: false,
  mac: {
    target: [{ target: "dmg", arch: ["arm64"] }],
    icon: "resources/icon.icns",
    category: "public.app-category.developer-tools",
    extendInfo: {
      NSLocalNetworkUsageDescription: "HCode 和你启动的开发工具需要访问局域网，用于连接本地服务、调试设备和直传文件。",
    },
    // 不让 builder 自动选择证书。install:app 在主程序 UUID 确定后单独签署本机包。
    identity: null,
    darkModeSupport: true,
  },
  dmg: { title: "HCode ${version}" },
};
