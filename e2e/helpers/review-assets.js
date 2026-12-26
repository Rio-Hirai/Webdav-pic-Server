// 各ブラウザ試験で実サーバーや蔵書に接続せず、同じプレビュー本体を配信する。
module.exports = {
  '/review': 'public/review.html',
  '/review/js/review.js': 'public/js/review.js',
  '/review/js/image-templates.js': 'public/js/image-templates.js',
  '/review/js/review-spreads.js': 'public/js/review-spreads.js',
  '/review/js/review-load-queue.js': 'public/js/review-load-queue.js',
  '/review/css/review.css': 'public/css/review.css',
};
