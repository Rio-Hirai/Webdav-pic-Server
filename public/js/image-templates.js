(() => {
  const templates = [
    { id: "smallest", label: "最小", size: 640, quality: 10, mode: 3 },
    { id: "small", label: "軽量", size: 720, quality: 30, mode: 1 },
    { id: "medium", label: "標準", size: 1040, quality: 50, mode: 2 },
    { id: "large", label: "高画質", size: 1440, quality: 70, mode: 3 },
    { id: "hq", label: "最高画質", size: 2400, quality: 85, mode: 3 },
  ];
  if (typeof module === "object" && module.exports) {
    module.exports = templates;
  } else {
    window.ImageTemplates = templates;
  }
})();
