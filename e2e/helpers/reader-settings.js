async function setReaderOption(page, name, value) {
  await page.locator('#btnReaderSettings').click();
  await page.locator(`input[name="${name}"][value="${value}"]`).check();
  await page.locator('#btnCloseReaderSettings').click();
}

async function togglePageFit(page) {
  const height = await page.locator('body').evaluate(el => el.classList.contains('is-reader-fit-height'));
  await setReaderOption(page, 'readerPageFit', height ? 'width' : 'height');
}

module.exports = { setReaderOption, togglePageFit };
