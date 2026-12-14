# ParaTrace — Paragliding Flight, Video & Sensor Analyzer

パラグライダーの **IGC フライトログ・アクションカメラ動画・iPhone Sensor Logger（IMU / 姿勢 / 気圧計）・3D 衛星地形** を1画面で完全同期させて振り返るためのセルフホスト型 Web 解析ツールです。

Mac（Apple Silicon）上で常駐サーバーとして稼働させ、Tailscale（Tailnet）経由で Windows PC・スマホ・タブレットのブラウザから快適に利用できます。

---

## 主な機能

### 1. 3D 地形・軌跡ビューア（Three.js）
- **DEM 標高タイル（AWS Terrarium）＋衛星写真タイル** をサーバー側キャッシュ（`.cache/tiles/`）付きで読み込み、実地形上に 3D フライト軌跡を描画。
- **4つのカメラモード**: `Orbit` / `追従 (Chase)` / `FPV` / `真上 (Top)`。
- **4つの軌跡カラーリング**: バリオ（昇降速度）/ 対地速度 / 対地高度（AGL）/ Gフォース。
- **実写地表オーバーレイ（Real-Video Ground Overlay）**:
  - フライト動画と IGC・DEM から、SegFormer-b0（Apple Silicon MPS / Colab T4 GPU）で空・翼・パイロットを自動マスクし、地表のみをオルソ投影して `ground_overlay.png` + `ground_overlay.json` を生成。
  - フロントエンド側（[public/js/terrain.js](public/js/terrain.js)）で **OKLab 空間の全体色調マッチング＋局所低周波ハーモナイゼーション＋境界フェザリング** を自動適用し、元の衛星地図に自然になじませて合成（デフォルト不透明度 `0%`、スライダーでリアルタイム調整）。

### 2. 動画同期・軽量化・自動時刻合わせ
- **Mac GPU（VideoToolbox）高速トランスコード**: 4K 原本や複数分割 MP4 をシーク最適化された 720p / 25fps H.264（`video_light.mp4`）へ自動変換＋サムネイル生成。
- **メタデータ保持 & タイムゾーン自動補正**:
  - FFmpeg 変換時にコンテナ・ストリーム・QuickTime タグのメタデータを保持（`-map_metadata 0 -map_metadata:s:v 0:s:v -map_metadata:s:a 0:s:a? -movflags +faststart+use_metadata_tags`）。
  - アクションカメラ／変換ツールが現地時刻に `Z` を付けてしまうクセ（例: UTC-3 で 3時間ズレる現象）を IGC のタイムゾーンとファイル名（`VID_YYYYMMDD_HHMMSS`）から自動検出・補正。
- **IMU × GPS 相互相関による高精度自動同期**: カメラ内蔵 IMU（Insta360 バイナリトレーラーからダウンコンバート前に抽出）または Sensor Logger のヨーレートと GPS 旋回率の相互相関から、同期オフセット（`offsetSec` / `harnessOffsetSec`）を自動算出。動画オフセットと SensorLog オフセットは独立管理。

### 3. iPhone Sensor Logger フル活用（IMU / 姿勢 / 気圧計）
- **1対多・多対1 どちらのファイル構成にも対応**（[scripts/extract_sensorlog.py](scripts/extract_sensorlog.py)）:
  - 1本の長時間記録（消し忘れ・1日つけっぱなし）を IGC の離陸〜着陸 UTC 範囲（前後 ±60秒マージン）へ自動トリミング。
  - 複数分割 ZIP / CSV を UTC タイムスタンプ順に自動結合してトリミング。
- **抽出・可視化センサー**:
  - **加速度・ジャイロ**: 10Hz G荷重（`g`）、重力軸自動キャリブレーションによるマウント非依存ヨーレート・乱気流指標、重力除去の線形加速度サージ（`linAccG`）。
  - **姿勢（`Orientation.csv`）**: 定常飛行時の中央値でゼロ点補正した実測ロール角・ピッチ角・ヨー角。
  - **気圧計（`Barometer.csv`）**: 大気圧（hPa）、気圧相対高度変化（ΔAlt m）、3秒窓で平滑化した高精度 **気圧バリオ（`baroVario` m/s）**。
  - **デバイス情報（`Metadata.csv`）**: 端末名（例: `iPhone 17`）を自動表示。
- **リアルタイム波形オシロスコープ**: `📊 計器・IMU` タブ内に再生位置中心の前後 ±25 秒ライブ4チャンネル波形（G荷重・気圧バリオ・ロール角・ピッチ角）を描画。

### 4. フライトライブラリ & Google Drive 自動連携
- **Google Drive IGC フォルダをベースに管理**:
  - Mac 上の Google Drive 同期フォルダ（環境変数 `GDRIVE_IGC_DIR`、既定は `.../My Drive/AI/data/paragliding/igc`）をスキャンし、各 `.igc` から `flights/<flightId>/` バンドルを自動生成（既存フライトとは開始 UTC 時刻・飛行時間で照合し重複防止）。
  - フライトライブラリの **「🔄 Drive同期」** ボタンまたは起動時の非同期バックグラウンド同期に対応。
- **離陸地点の自動逆ジオコーディング**:
  - IGC の `site` が空または `?` の場合、離陸座標から OpenStreetMap Nominatim でエリア名（地区＋市町村）を自動取得してタイトルへ反映（`.cache/geocode_cache.json` に約 100m グリッドでキャッシュ）。
- **後付けメディア追加（Attach）**:
  - IGC ベースの既存フライトカードからいつでも動画（複数分割OK）や SensorLog（複数 ZIP/CSV OK）を追加・差し替え可能。

### 5. 計器・分析・UX
- **高度プロファイルシークバー**（[public/js/altitudeBar.js](public/js/altitudeBar.js)）: サーマル/リッジ上昇帯ハイライト、ズーム、重ね合わせ指標切替（実測G / バリオ / 速度 / IMU揺れ / 気圧バリオ / 実測ロール）。
- **音響バリオメーター**（[public/js/varioAudio.js](public/js/varioAudio.js)）: Web Audio API による上昇ビープ・沈下アラーム。
- **自動ハイライト・操作ログ・風＆極曲線（Polar）解析**。
- **日英バイリンガル対応（i18n）**（[public/js/i18n.js](public/js/i18n.js)）＆スマホ対応レスポンシブレイアウト。

---

## ディレクトリ構成

```text
PraglidingTrace/
├── server.mjs                        # Node.js HTTP/API サーバー（0.0.0.0:3456、Range配信・非同期ジョブ管理）
├── public/
│   ├── index.html                    # メインUI・モーダル・設定ドロワー
│   ├── styles.css                    # レスポンシブスタイル
│   └── js/
│       ├── app.js                    # アプリケーション状態・同期再生・UI制御
│       ├── igcParser.js              # IGCパーサー・風推定・極曲線・上昇区間検出
│       ├── imuAnalyzer.js            # IMU重力軸キャリブレーション・GPS相互相関同期・高Gピーク検出
│       ├── terrain.js                # DEM/衛星タイル合成・OKLab色調補正付き地表オーバーレイ合成
│       ├── scene3d.js                # Three.js 3D地形・軌跡・グライダーモデル描画
│       ├── altitudeBar.js            # 高度プロファイルシークバー・各種オーバーレイ波形
│       ├── varioAudio.js             # Web Audio 音響バリオシンセ
│       └── i18n.js                   # 日本語 / 英語 辞書
├── scripts/
│   ├── flight_importer.mjs           # フライトバンドル生成・動画軽量化・Drive同期・逆ジオコーディング
│   ├── import_flight.mjs             # CLI からのフライト取り込みツール
│   ├── extract_imu.py                # Insta360 動画トレーラーからの 10Hz IMU 抽出
│   ├── extract_sensorlog.py          # Sensor Logger ZIP/CSV 統合・IGC区間自動トリミング・拡張センサー抽出
│   ├── generate_ground_overlay.py    # ローカル GPU (MPS/CUDA) 実写地表オルソオーバーレイ生成
│   └── convert_videos.mjs            # Windows/ローカル向け動画軽量化スクリプト
├── colab/
│   └── ParaTrace_Ground_Texture_Mapper.ipynb  # Google Colab T4 GPU 版 実写地表生成ノートブック
├── flights/                          # フライトバンドル保存先（.gitignore 対象）
└── .cache/                           # 地形タイル・逆ジオコーディングキャッシュ（.gitignore 対象）
```

---

## セットアップ & 起動

### 前提環境
- Node.js 20+
- FFmpeg / FFprobe（macOS は `brew install ffmpeg`）
- Python 3（Sensor Logger / Insta360 IMU 抽出用。実写地表オーバーレイをローカル実行する場合は `.venv` に `torch`, `transformers`, `opencv-python`, `pillow`, `scipy`, `requests`）

### 起動方法
```bash
node server.mjs
```
- デフォルトは `http://0.0.0.0:3456` で待ち受けます（`PORT` / `HOST` / `GDRIVE_IGC_DIR` 環境変数で変更可能）。
- Tailscale 接続中の別端末（Windows PC 等）からは `http://<Tailscale IP>:3456` でそのままアクセスできます。

### Google Drive IGC の手動同期（CLI）
macOS の `launchd` 常駐プロセスから `~/Library/CloudStorage` へアクセスするには、システム設定の「プライバシーとセキュリティ → フルディスクアクセス」で `/opt/homebrew/bin/node` を許可するか、ターミナルから以下を実行します：
```bash
node -e "import('./scripts/flight_importer.mjs').then(async m => console.log(await m.syncGDriveIgcFlights()))"
```

---

## 主なサーバー API

| メソッド & パス | 用途 |
|---|---|
| `GET /api/health` | ヘルスチェック |
| `GET /api/flights` | フライトバンドル一覧取得 |
| `POST /api/flights/sync-gdrive` | Google Drive IGC フォルダとの差分同期 |
| `POST /api/flights/import/init` | 新規フライト取り込みジョブ作成 |
| `POST /api/flights/:id/attach/init` | 既存フライトへの動画・SensorLog 追加ジョブ作成 |
| `PUT /api/flights/import/upload?job=...&kind=igc\|video\|harness` | ストリーミングファイルアップロード |
| `POST /api/flights/import/start?job=...` | 新規取り込み処理のバックグラウンド開始 |
| `POST /api/flights/:id/attach/start?job=...` | 既存フライトへのメディア追加処理開始 |
| `GET /api/jobs/:jobId` | 変換・生成ジョブの進捗ポーリング |
| `POST /api/flights/:id/overlay/generate` | ローカル GPU による実写地表オーバーレイ自動生成 |
| `PUT /api/flights/:id/overlay?file=ground_overlay.png\|.json` | Colab 生成オーバーレイの手動アップロード |
| `PATCH / DELETE /api/flights/:id` | メタデータ（タイトル・エリア・メモ・お気に入り・オフセット・ログ）更新／削除 |
| `GET /api/tile/:kind/:z/:x/:y` | DEM / 衛星地図タイルのキャッシュ付きプロキシ |
