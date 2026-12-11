# 本クリップ

オーディオブックのクリップを、もう1台の端末で再生しながら録音 → AIで文字起こし・整形 → 感想のポイントを音声で話す → Notionの「Book List」の本のページの「Points」に追記するWebアプリ。

- 画面: GitHub Pages（index.html）
- サーバー: Supabase Edge Function `book-clip`（quruquruyuki's Project）
- 使うシークレット: ALLOWED_EMAIL / OPENAI_API_KEY / ANTHROPIC_API_KEY / NOTION_API_KEY
- モデルは app_settings（app = book-clip）の `transcribe_model` / `tidy_model` で変えられる
