# opencode-remote-ops

**OpenCode Desktop 원격 작업 플러그인**: 오른쪽 패널에서 SSH, MySQL, PostgreSQL, Redis, S3 연결을 관리하고 AI가 제어된 도구로 원격 작업을 실행하도록 합니다.

[English](README.md) | [简体中文](README.zh.md) | [繁體中文](README.zht.md) | [日本語](README.ja.md) | 한국어 | [Deutsch](README.de.md) | [Español](README.es.md) | [Français](README.fr.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## 기능

- **계정 가져오기/내보내기**: Remote Ops 설정 페이지에서 전체 또는 선택한 연결(SSH, MySQL, PostgreSQL, Redis, S3)과 OS 키체인 자격 증명(SSH 개인 키/암호 구문/비밀번호, DB/Redis 비밀번호, S3 Secret Access Key/Session Token)을 암호 구문으로 암호화한 JSON 파일(scrypt + AES-256-GCM)로 다운로드 폴더에 내보낼 수 있습니다. SSH 터널을 쓰는 DB/Redis 연결을 선택하면 종속된 SSH 연결이 자동으로 포함되고 잠깁니다. 가져오기는 자격 증명이 없는 미리보기를 표시하고 같은 종류·같은 이름 충돌에 대해 건너뛰기 또는 덮어쓰기를 적용합니다(덮어쓰기는 연결을 해제하고 메타데이터와 자격 증명을 완전히 교체). 로컬(같은 컴퓨터) OpenCode server가 필요합니다.
- **통합 연결 관리**: 사이드 패널을 '작업 / 연결 관리'로 전환하며, 연결 관리에서는 이름·호스트·태그 검색, 프로토콜·태그 필터링, SSH, MySQL, PostgreSQL, Redis, S3 연결 관리를 지원합니다. 새 연결/편집은 별도 대화상자에서 진행되며, 연결별 승인 범위(전역 설정 따르기, 기본 / 쓰기 작업만 / 모든 작업; 전역 설정을 따르면 전역 범위, 아니면 더 엄격한 항목 적용), 전역 승인 방식(수동 / 자동 승인 모델), 읽기 전용 연결과 자동 연결을 지원합니다.
- **다국어 인터페이스**: UI 문구는 OpenCode의 언어 설정을 따르며 중국어 간체, 중국어 번체, English, 日本語, 한국어, Deutsch, Español, Français를 기본 제공합니다. 그 외 언어는 영어로 대체되며, 언어를 변경하면 패널과 대화상자가 실시간으로 갱신됩니다.
- **AI 도구 통합**: 연결 추가/수정(누락된 자격 증명은 안전한 대화상자로 입력, 연결 테스트 통과 후에만 저장), SSH 실행, SSH 파일 업로드/다운로드, SQL 쿼리, SQL 파일 내보내기/가져오기(전체 데이터베이스 또는 지정 테이블을 `.sql` 파일로 내보내기, `.sql` 파일 가져오기는 승인이 필요할 때 승인 모델 없이 바로 사람 확인으로 진행), 스키마 조회, Redis 명령, S3 객체 작업을 아우르는 16개 도구를 제공합니다. LAN/원격 서버, 데이터베이스 또는 저장된 연결이 언급되면 먼저 `remote_list_connections`를 호출하도록 안내하는 짧은 `remote-ops` 스킬도 등록합니다.
- **내장 드라이버**: server 영역은 OpenCode Desktop에 내장된 Bun 런타임의 `Bun.SQL` / `Bun.RedisClient` / `Bun.S3Client`를 사용하며 SSH / SFTP / SSH 터널에는 `ssh2`를 사용합니다(로컬 `ssh`/`scp` 미사용). 데이터베이스 클라이언트, Redis 클라이언트, AWS CLI, OpenSSH를 설치할 필요가 없습니다.
- **자격 증명 보안**: 개인 키, 비밀번호, S3 Secret Access Key / Session Token은 OS 키체인에만 저장되며 Store, 로그, 감사 기록, 도구 결과에 기록되지 않습니다.
- **쓰기 작업 확인**: 쓰기 명령, 쓰기 SQL, Redis 쓰기/민감 명령, S3 쓰기 및 삭제는 기본적으로 사람의 확인을 거칩니다. **항상 허용**은 플러그인 밖에 저장됩니다: **호스트 기본값(프로젝트)** 은 OpenCode의 프로젝트 수준 저장된 허용을 이용하고, **현재 세션만** 은 현재 세션 권한에 허용 규칙을 저장합니다(새 세션에서는 다시 확인; 어느 모드도 승인 상태를 플러그인 Store에 저장하지 않음). 읽기 전용 연결은 계속 쓰기 작업을 즉시 거부합니다.
- **실시간 작업 스트림 및 감사**: 오른쪽 패널이 현재 세션(하위 에이전트 세션 포함)의 작업 상태, 소요 시간, 출력을 표시합니다. 연결별/쓰기만 필터링을 지원하며 실행 중인 작업은 작업 스트림에서 수동으로 중지할 수 있습니다(중지 버튼 또는 오른쪽 클릭 메뉴). 쓰기 작업은 중지 전에 확인하며, 중지해도 이미 실행된 내용은 롤백되지 않습니다. 감사 기록은 마스킹되어 최근 500개까지 보관됩니다.
- **명시적 보안 경계**: 데이터베이스/Redis/S3 내장 드라이버는 server와 Desktop이 같은 머신에 있고 런타임이 지원할 때만 활성화됩니다(fail-closed). S3는 환경 변수 자격 증명을 무시합니다.

## 지원 도구

| 도구 | 읽기/쓰기 | 설명 |
|---|---|---|
| `remote_list_connections` | 읽기 전용 | 저장된 연결의 안전한 메타데이터를 나열해 AI가 `connectionId`를 얻도록 합니다. |
| `remote_save_connection` | 쓰기(자격 증명 입력창 + 테스트) | 저장된 SSH / MySQL / PostgreSQL / Redis / S3 연결을 추가하거나 수정합니다. `connectionId`를 생략하면 추가, 전달하면 전달한 필드만 수정합니다(`kind`는 필수이며 변경 불가, 생략한 필드는 기존 값 유지, 생략/빈 자격 증명은 키체인의 기존 값 사용, 새 자격 증명이 필요할 때만 대화상자/편집 양식을 엽니다). 연결 테스트를 통과한 경우에만 저장합니다. |
| `ssh_exec` | 읽기/쓰기 | SSH 연결에서 명령을 실행합니다. 쓰기 명령은 확인이 필요합니다. `timeoutSec` 1..3600. |
| `ssh_upload` | 쓰기(확인 필요) | 내장 `ssh2` SFTP로 로컬 단일 파일을 SSH 원격 경로로 업로드합니다. 상대 로컬 경로는 현재 작업 영역을 기준으로 해석되며 읽기 전용 연결에서는 거부됩니다. `timeoutSec` 1..3600, 기본값 300. |
| `ssh_download` | 읽기(로컬에 쓰기, 확인 필요) | 내장 `ssh2` SFTP로 SSH 원격 단일 파일을 로컬 경로로 다운로드합니다. 상대 로컬 경로는 현재 작업 영역을 기준으로 해석되며 읽기 전용 연결에서도 허용되지만 여전히 확인이 필요합니다. `timeoutSec` 1..3600, 기본값 300. |
| `db_query` | 읽기/쓰기 | MySQL / PostgreSQL 연결에서 SQL을 실행합니다. 쓰기 SQL은 확인이 필요합니다. `maxRows` 1..200. |
| `db_schema` | 읽기 전용 | MySQL / PostgreSQL의 테이블 목록 또는 테이블 컬럼을 조회합니다. |
| `db_export` | 읽기(로컬 파일 쓰기, 확인 필요) | 저장된 MySQL / PostgreSQL 연결을 단일 `.sql` 파일로 내보냅니다(전체 데이터베이스 또는 `tables`로 지정한 최대 200개 테이블 하위 집합). 로컬 파일을 쓰는 읽기 전용 작업으로 현재 승인 정책에 따라 확인하며 읽기 전용 연결에서도 허용됩니다. `localPath`는 선택 사항(상대 경로는 작업 영역 기준, 생략 시 `db-export-YYYYMMDD-HHMMSS-<4자리 16진수>.sql` 생성); `includeSchema` / `includeData` 기본값 `true`; `timeoutSec` 1..3600, 기본값 600; 파일 상한 1 GiB; 기존 파일 덮어쓰지 않음. |
| `db_import` | 쓰기(사람 검토만, 승인 모델 미사용) | 로컬 `.sql` 파일을 스트리밍으로 분할해 저장된 MySQL / PostgreSQL 연결에 문장 하나씩 실행하며 첫 오류에서 중지합니다. 승인이 필요할 때는 승인 모델을 거치지 않고 바로 사람 확인으로 진행하며, 저장된 '항상 허용' 규칙과 '항상 허용' 버튼은 다른 작업과 동일하게 동작합니다. 읽기 전용 연결에서는 거부됩니다. 확인 전 사전 검사에서 파일 크기, 문장 수, 분류별 개수, 파괴적 문장 수를 표시합니다. 실패 시 실패한 문장 번호와 줄 번호를 반환합니다. PostgreSQL `COPY ... FROM stdin`과 psql 메타 명령은 지원하지 않습니다. 파일 상한 1 GiB, 단일 문장 64M자; 파일 내용은 도구 결과, 스냅샷, 작업 스트림, 감사 기록에 들어가지 않습니다. |
| `redis_command` | 읽기/쓰기 | 단일 Redis 명령을 실행하며 `args`는 명령 이름과 인수 배열입니다. 허용 목록의 읽기 전용 명령은 확인 없이 실행되고 나머지는 확인이 필요합니다. 구독/블로킹/트랜잭션 명령은 거부됩니다. |
| `s3_list` | 읽기 전용 | S3 Bucket의 객체를 나열합니다(`prefix`, `maxKeys` 1..200, `startAfter`). |
| `s3_stat` | 읽기 전용 | 객체 크기, ETag, Content-Type, 수정 시간을 조회합니다. |
| `s3_read` | 읽기 전용 | 객체를 범위 읽기합니다(`offset`, `maxBytes` 1..65536). 유효한 UTF-8이면 텍스트를, 아니면 최대 256바이트의 16진수 미리보기를 반환합니다. |
| `s3_write` | 쓰기(확인 필요) | UTF-8 텍스트 객체를 씁니다(최대 256K자). `contentType`은 선택 사항입니다. |
| `s3_delete` | 쓰기(확인 필요) | 단일 S3 객체를 삭제합니다. |
| `s3_presign` | 읽기 전용 | GET/HEAD용 미리 서명된 URL을 생성합니다(기본 GET, `expiresIn` 60..604800초). |

## 환경 요구 사항

- **OpenCode Desktop 2.6.x**(플러그인 계약 `1.22`, 2.6.7에서 검증됨).
- **SSH / SFTP / SSH 터널**: 내장 `ssh2` 드라이버가 처리하며 시스템 `ssh`/`scp`에 의존하지 않고 OpenSSH를 설치할 필요가 없습니다.
- **MySQL / PostgreSQL / Redis / S3**: `mysql.exe`, `psql`, `redis-cli`, `aws`, `mc`를 설치할 필요가 없으며 OpenCode server에 내장된 Bun 런타임이 구동합니다.
- 개발 및 테스트에만 **Node.js >= 20**이 필요합니다.

## 설치

### 방법 1: npm으로 설치(권장)

npm에 게시됨: <https://www.npmjs.com/package/opencode-remote-ops>

```bash
opencode plugin add opencode-remote-ops@latest
```

`@latest`는 OpenCode 시작 시 업데이트를 자동 확인합니다. 특정 버전(예: `opencode-remote-ops@0.10.0`)을 고정하거나 `opencode plugin update`로 수동 업데이트할 수도 있습니다.

`opencode.jsonc`에 직접 추가할 수도 있습니다:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-remote-ops"]
}
```

### 방법 2: 로컬 플러그인 디렉터리(저장소 클론)

저장소를 OpenCode의 로컬 플러그인 디렉터리에 두고 디렉터리 이름을 `opencode-remote-ops`로 유지합니다:

```bash
# macOS / Linux / Git Bash
mkdir -p ~/.config/opencode/plugins
git clone https://github.com/daemtri/opencode-remote-ops.git ~/.config/opencode/plugins/opencode-remote-ops
cd ~/.config/opencode/plugins/opencode-remote-ops
npm install --omit=dev
```

```powershell
# Windows PowerShell
$dir = "$env:USERPROFILE\.config\opencode\plugins\opencode-remote-ops"
New-Item -ItemType Directory -Force (Split-Path $dir) | Out-Null
git clone https://github.com/daemtri/opencode-remote-ops.git $dir
Set-Location $dir
npm install --omit=dev
```

설치 또는 업데이트 후(로컬 클론은 업데이트 후 `npm install --omit=dev`를 다시 실행):

1. OpenCode Desktop을 재시작하거나 **설정 → 확장 → 플러그인**에서 **다시 로드**를 클릭해 플러그인을 다시 탐색합니다.
2. "플러그인 Remote Ops를 활성화할까요?" 권한 확인이 표시되면 **활성화**를 클릭합니다.
3. OpenCode CLI에서 플러그인이 로드되었는지 확인합니다: `opencode api plugin.list` (Windows Desktop에서는 설치 디렉터리의 `opencode-cli.exe api plugin.list` 사용).

출력에 `id: "remote-ops"`, `features: { server: true, gui: true }`, `state.status: "active"`가 포함되어야 합니다.

> 로컬 디렉터리를 업데이트할 때는 플러그인 디렉터리에서 `git pull`을 실행한 뒤 플러그인을 재시작하거나 다시 로드하세요. GUI 영역이 실행 중일 때 파일을 덮어쓰면 다시 로드되지 않을 수 있습니다.

## 사용

### 1. 연결 만들기

오른쪽 **"원격 작업"** 패널을 열고 **연결 관리**로 전환한 뒤 **새 연결**을 클릭합니다(명령 팔레트에서 `Remote Ops: 연결 관리`를 실행해도 됩니다).

| 유형 | 필드 | 설명 |
|---|---|---|
| **SSH** | 호스트, 포트, 사용자 이름, 인증 방식(PEM 개인 키 / 비밀번호), 개인 키 패스프레이즈(선택) | 기본 포트 22. |
| **MySQL / PostgreSQL** | 호스트, 포트, 데이터베이스 이름, 사용자 이름, 비밀번호, SSH 터널(선택) | 기본 포트 3306 / 5432. |
| **Redis** | 호스트, 포트(기본 6379), 데이터베이스 인덱스(기본 0), 사용자 이름(선택), 비밀번호(선택), SSH 터널(선택) | Redis 7.2+ 필요. |
| **S3** | Endpoint(선택), Region(기본 `us-east-1`), Bucket, Access Key ID, Secret Access Key, Session Token(선택), Virtual Hosted Style | Endpoint에 직접 연결하며 SSH 터널을 사용하지 않습니다. |

S3 설정 팁:

- **AWS S3**: Endpoint는 비워 두고 Region에 AWS 리전을 입력합니다. Virtual Hosted Style 사용 여부는 접근 방식에 따라 결정합니다.
- **Alibaba Cloud OSS**: Endpoint에 `https://oss-cn-shanghai.aliyuncs.com`(리전에 맞게 변경), Region에 `oss-cn-shanghai`를 입력하고 **Virtual Hosted Style을 켭니다**(`<bucket>.oss-cn-shanghai.aliyuncs.com` 형식으로 접근).
- **MinIO / R2 / 기타 S3 호환 서비스**: Endpoint에 서비스 제공업체의 `https://...` 주소를 입력하고 제공업체 문서에 따라 Virtual Hosted Style 사용 여부를 선택합니다.

기타 규칙:

- 같은 유형(SSH / MySQL / PostgreSQL / Redis / S3) 내에서는 연결 이름이 중복될 수 없습니다(앞뒤 공백 무시, 대소문자 구분 안 함). 다른 유형 간에는 같은 이름을 사용할 수 있습니다.
- 민감한 필드는 편집 시 비워 두면 기존 값을 유지합니다. 연결을 삭제하면 키체인의 자격 증명도 함께 삭제됩니다.
- "읽기 전용 연결" 스위치를 켜면 해당 연결의 쓰기 작업은 확인 창 없이 즉시 거부됩니다.
- 인터페이스에는 수동 연결/연결 해제 버튼이 없습니다. AI가 도구를 호출할 때 자동으로 연결되며 패널은 연결 상태만 표시합니다.

### 2. AI에게 작업 맡기기

AI는 먼저 `remote_list_connections`를 호출해 `connectionId`를 얻은 다음 해당 도구를 호출합니다. 예:

- SSH: `ssh_exec(connectionId, command, timeoutSec?)`
- SSH 파일: `ssh_upload(connectionId, localPath, remotePath, timeoutSec?)`, `ssh_download(connectionId, remotePath, localPath, timeoutSec?)`
- 데이터베이스: `db_query(connectionId, sql, maxRows?)`, `db_schema(connectionId, table?)`, `db_export(connectionId, localPath?, tables?, includeSchema?, includeData?, timeoutSec?)`, `db_import(connectionId, localPath, timeoutSec?)`
- Redis: `redis_command(connectionId, args, timeoutSec?)`, 예: `["GET", "key"]`
- S3: `s3_list(connectionId, prefix?, maxKeys?, startAfter?, timeoutSec?)`, `s3_read(connectionId, key, offset?, maxBytes?, timeoutSec?)`, `s3_presign(connectionId, key, method?, expiresIn?, timeoutSec?)`
- 연결 추가/수정: `remote_save_connection(kind, name, ...)`로 추가(사용자가 직접 제공하지 않은 자격 증명은 생략하면 플러그인이 안전한 대화상자/SSH 개인 키는 미리 채워진 양식으로 입력을 요청), `remote_save_connection(connectionId, kind, ...)`로 수정(전달한 필드만 변경, 생략한 자격 증명은 키체인 기존 값 사용, 새 자격 증명이 필요할 때만 대화상자/편집 양식을 엶). 연결 테스트를 통과한 후에만 저장됩니다.

실제 적용되는 승인 방식과 범위에 따라 작업이 바로 실행되거나, 승인 모델이 판단하거나(자동 승인), 확인 대화상자에서 **실행**을 클릭할 때까지 대기합니다. 호스트 권한 대화상자(앱 내 dock 또는 OS 백그라운드 알림)는 **항상 허용**을 제공하며, 저장 방식은 설정의 항상 허용 저장 방식에서 선택합니다: **호스트 기본값(프로젝트)** 은 OpenCode의 프로젝트 수준 저장된 허용을 이용하고, **현재 세션만** 은 현재 세션 권한에 allow 규칙을 씁니다(새 세션에서는 다시 확인; 일치하는 세션 규칙은 수동 확인과 승인 모델을 모두 건너뜀). 읽기/쓰기 범위는 서로 허용하지 않으며, 읽기 전용 연결은 어떤 승인 확인보다 먼저 쓰기를 거부합니다. 대체 확인 대화상자의 **항상 허용**은 세션 모드에서만 제공됩니다. 자동 승인은 저위험 작업을 자동으로 승인할 수 있으며, 고위험 작업이나 승인 실패 시 사유를 표시하는 확인 대화상자를 엽니다. **거부** 또는 대화상자의 닫기 버튼을 클릭하면 감사 기록에 남습니다. 대화상자 바깥을 클릭하거나 Esc를 눌러도 확인창이 닫히지 않고 계속 대기합니다.

### 3. 패널 및 감사

- **기본 패널**: 연결 상태 요약, 작업 스트림과 연결 관리를 단일 버튼으로 전환, 현재 세션 기준 작업 스트림과 연결별/쓰기만 필터, 표시 지우기, Remote Ops 설정 페이지를 바로 여는 설정 버튼.
- **연결 관리 보기**: 이름·호스트·태그 검색, 프로토콜·태그 필터, 연결 카드(유형 배지, 대상 주소, 태그), 편집/삭제(삭제는 확인 필요). 새 연결/편집은 별도 대화상자에서 진행되며 하단의 설정 버튼으로 Remote Ops 설정 페이지를 바로 열 수 있습니다.
- **Remote Ops 설정 페이지**: 기본 패널 하단과 연결 관리 하단의 설정 버튼이 OpenCode 공식 설정 페이지(`Layout.OpenSettings("remote-ops")`)를 바로 엽니다(별도 설정 대화상자 없음). 전역 승인 방식(수동 / 자동), 승인 범위(쓰기 작업만 / 모든 작업), 항상 허용 저장 방식(호스트 기본값 프로젝트 수준 / 현재 세션만), 승인 모델(자동 승인 시 표시), "감사에 마스킹된 출력 요약 저장" 전환, 감사 기록 지우기(확인 필요)를 제공합니다. 플러그인은 더 이상 기억된 승인을 저장하거나 나열하지 않습니다. 프로젝트 수준 저장된 허용은 OpenCode가 관리하고 세션 규칙은 세션에 저장됩니다.
- 작업 스트림의 "지우기"는 현재 세션(하위 에이전트 세션 포함)의 메모리 표시만 지우고 해당 필터를 초기화하며 감사 기록은 삭제하지 않습니다. 기본적으로 세션당 최근 200개 작업(전체 상한은 세션별 설정에 연동)과 최근 500개 감사 기록을 보관하며, 설정에서 변경할 수 있습니다(세션당 작업 수 100/200/500/1000, 감사 항목 수 200/500/1000/2000). 낮추면 기존 기록이 즉시 정리됩니다.

### 4. 계정 가져오기/내보내기

Remote Ops 설정 페이지에는 **계정 가져오기/내보내기** 섹션이 있습니다. **내보내기**를 누르면 연결 선택 대화상자가 열립니다(기본적으로 내보낼 수 있는 모든 연결이 선택됨. SSH 터널을 쓰는 DB/Redis 연결을 선택하면 종속 SSH 연결이 자동 선택되어 잠김. 터널 대상을 확인할 수 없는 연결은 차단됨). 확인 후 암호화 암호 구문을 두 번 입력하면(8~1024자) 암호화된 봉투가 `remote-ops-accounts-YYYYMMDD-HHMMSS.json` 파일로 다운로드 폴더에 저장됩니다. 개인 키와 비밀번호가 들어 있으므로 파일과 암호 구문을 안전하게 보관하세요.

**가져오기**는 내보내기 JSON 파일을 고르고 암호 구문을 입력한 뒤, 각 연결의 이름·종류·대상·자격 증명 포함 여부·상태(새 항목, 이름 충돌, 잘못된 항목과 이유)를 보여주는 미리보기를 표시합니다. **같은 이름 건너뛰기(로컬 유지)** 또는 **같은 이름 덮어쓰기**를 선택할 수 있습니다. 덮어쓰기는 로컬 연결 ID와 위치를 유지하고 활성 런타임을 연결 해제하며 메타데이터와 자격 증명을 완전히 교체합니다(파일에 없는 선택적 자격 증명과 이전 인증 방식의 잔여 데이터는 삭제). 기존 호스트 저장된 허용이나 세션 규칙은 플러그인이 지우지 않습니다. 잘못된 항목은 건너뛰고 실패 이유는 설정 페이지 알림에 표시됩니다. 가져오기는 연결을 테스트하거나 자동 연결하지 않습니다.

### 5. SQL 파일 내보내기/가져오기

**내보내기**(`db_export`)는 저장된 MySQL / PostgreSQL 연결을 구조와 데이터를 포함한 단일 평문 UTF-8 `.sql` 파일로 씁니다. `localPath`는 선택 사항이며 상대 경로는 현재 작업 영역 기준으로 해석되고, 생략하거나 빈 문자열을 전달하면 작업 영역 루트에 `db-export-YYYYMMDD-HHMMSS-<4자리 16진수>.sql` 파일을 만듭니다. `tables`(최대 200개 테이블 이름)를 지정하면 해당 테이블 하위 집합만 내보내고, 생략하면 현재 전체 데이터베이스(PostgreSQL은 현재 스키마)를 내보냅니다. `includeSchema`와 `includeData`는 기본 `true`이며 최소 하나는 `true`여야 합니다. `timeoutSec`은 1..3600초(기본 600)입니다. 기존 대상 파일은 덮어쓰지 않으며 임시 파일에 먼저 쓴 뒤 성공 시 원자적으로 이름을 바꿉니다. MySQL 출력에는 세션 `SET` 헤더/푸터, `SHOW CREATE TABLE`, 전체 데이터베이스 스키마 내보내기 시 뷰·루틴·트리거·이벤트가 포함됩니다. PostgreSQL 출력은 `BEGIN;`/`COMMIT;`로 감싸며 현재 스키마의 enum, 시퀀스, 테이블, 제약/인덱스, 주석을 포함합니다(함수, 뷰, 트리거는 전체 데이터베이스 스키마 내보내기 시에만 포함). 도구는 파일 경로, 바이트 수, 테이블/행/문장 통계만 반환하며 SQL 내용은 반환하지 않습니다.

**가져오기**(`db_import`)는 UTF-8 `.sql` 파일(상대 경로는 현재 작업 영역 기준이며 상대 경로 사용 시 작업 영역이 필요)을 스트리밍으로 읽어 문장 하나씩 실행하고 첫 오류에서 중지합니다. 확인 대화상자를 띄우기 전에 사전 검사로 파일을 검증하고(일반 파일, ≤1 GiB, NUL 없는 엄격한 UTF-8, 단일 문장 ≤64M자, 비어 있지 않음) 확인 대화상자와 작업 스트림에 요약을 표시합니다: 파일 경로와 크기, 전체 문장 수, 분류별 개수(CREATE / INSERT / ALTER / DROP / TRUNCATE / DELETE / UPDATE / SELECT / 기타), 파괴적 문장(DROP, TRUNCATE, DELETE, ALTER) 수. PostgreSQL `COPY ... FROM stdin` 데이터 블록과 psql 메타 명령(`\connect`, `\restrict`, `\.` 등)은 사전 검사에서 줄 번호와 함께 거부됩니다. **가져오기는 승인 모델을 사용하지 않습니다**: 승인이 필요할 때는 바로 사람 확인으로 진행하며, 저장된 '항상 허용' 규칙(호스트 저장된 허용 또는 세션 규칙)과 '항상 허용' 선택은 다른 작업과 동일하게 동작합니다. 읽기 전용 연결에서는 사전 검사 전에 거부됩니다. 실패 시 실패한 문장 번호, 시작 줄 번호, 실행된 문장 수를 반환하며 데이터베이스 오류는 마스킹(자격 증명 제거)되고 ≤1000자로 잘리며, 플러그인은 SQL 문장 텍스트를 덧붙이지 않습니다. 확인 후 파일이 변경되었을 수 있으므로 실행 시 다시 검증합니다. 성공 시 경로, 바이트 수, 문장/실행/영향 행 수 통계만 반환하며 SQL 내용은 반환하지 않습니다.

## 보안 모델

- **자격 증명은 OS 키체인에만 저장**됩니다(Windows Credential Manager / macOS Keychain / Linux Secret Service). Store에는 비민감 연결 메타데이터(id, 이름, 유형, 태그, 읽기 전용 표시, 대상, `sshTunnel`, Redis/S3 비민감 필드 등), 감사 기록, 설정만 저장되며 플러그인은 승인을 저장하지 않습니다.
- **AI는 자격 증명에 접근하지 않습니다**: 내장 드라이버가 프로브/작업을 실행할 때 GUI는 로컬 RPC `dbRun` / `redisRun` / `s3Run` / `ssh*`를 통해 이번 작업의 비밀번호, 개인 키 또는 S3 키를 일시적으로 전달합니다. 쿼리가 끝나거나 시간 초과/취소되면 해제되며 디스크, 로그, 감사 기록에 남지 않고 오류 메시지는 마스킹됩니다.
- **같은 머신 검증**: 내장 드라이버는 `Servers.Endpoint().sameMachine === true`일 때만 활성화됩니다. 확인할 수 없거나 다른 머신이면 fail-closed 오류를 내고 시스템 클라이언트로 폴백하지 않습니다.
- **자동 연결**: AI가 어떤 연결을 처음 사용할 때 자동으로 연결됩니다. 쓰기 작업은 여전히 먼저 확인이 필요합니다. 연결 실패 시 마스킹된 오류가 표시되고 다음 AI 작업에서 자동으로 재시도합니다.
- **쓰기 확인 및 읽기 전용**: `classifyCommand` / `classifySql` / `classifyRedisCommand`는 알 수 없는 작업을 보수적으로 쓰기/민감 작업으로 간주합니다. `s3_write`/`s3_delete`는 항상 확인이 필요합니다. 읽기 전용 분류는 확인 정책일 뿐 샌드박스가 아니므로 최소 권한 계정을 사용하세요.
- **승인 방식과 범위**: 승인 방식은 전역 설정에서 결정하며(수동 또는 자동 모델), 승인 범위는 각 연결과 전역 설정에서 선택합니다(전역 설정 따르기 / 쓰기 작업만 / 모든 작업). 전역 설정을 따르면 전역 범위, 아니면 더 엄격한 항목이 적용됩니다. 자동 승인은 server 플러그인의 무상태 `experimental.generate` API로 설정된 모델을 호출하며(기록·도구 없음) 작업 메타데이터와 마스킹된 명령/SQL만 전송하고 자격 증명은 보내지 않습니다. 모델은 저위험 작업을 자동으로 승인할 수 있지만 사용자를 대신해 거부할 수는 없습니다. 고위험 판정·모델 미설정·시간 초과·RPC 실패·잘못된 출력은 사유를 표시하는 수동 확인으로 전환합니다. 읽기 전용 연결은 쓰기 작업을 계속 즉시 거부합니다.수동 확인 사유는 OpenCode의 현재 인터페이스 언어로 반환됩니다.
- **항상 허용 저장 방식**: 플러그인은 승인을 저장하지 않습니다. **호스트 기본값(프로젝트)** 모드에서 플러그인은 범위 키(`connectionId|tool|read` 또는 `connectionId|tool|write`)를 `resources`와 `save` 모두로 전달하므로 OpenCode가 프로젝트 수준 저장된 허용으로 저장합니다. evaluate hook은 호스트 `allow`를 그대로 두며(설정된 `remote_ops` allow 규칙도 통과), `db_import` 같은 `forceManual` 작업은 항상 `ask`로 강제합니다. **현재 세션만** 모드에서 호스트 또는 대체 대화상자의 **항상 허용**은 `ctx.session.update`로 `Session.Info.permissions`에 `{ action: "remote_ops", resource: scopeKey, effect: "allow" }`를 추가합니다. 승인 확인 전에 세션 규칙을 읽어 정확히 일치하면 수동 확인과 AI 승인 모델을 모두 건너뜁니다. evaluate hook은 일치하는 세션 규칙만 허용하고 그 외에는 `ask`로 강제합니다. 읽기/쓰기 범위는 서로 허용하지 않으며 읽기 전용 연결의 쓰기 거부는 모든 확인보다 앞섭니다. 이전 `approvals` Store 데이터는 이전하지 않습니다.
- **Redis**: 허용 목록의 읽기 전용 명령은 확인 없이 실행되고 나머지는 확인이 필요합니다. 구독/블로킹/트랜잭션 제어 명령은 거부됩니다. 비밀번호는 비워 둘 수 있습니다.
- **S3**: Secret Access Key / Session Token은 키체인에 저장할 수 있습니다. S3 자격 증명 패턴 및 `X-Amz-Signature` / `X-Amz-Credential` / `X-Amz-Security-Token`은 요약/감사 기록에서 마스킹됩니다. `s3_presign`이 반환한 미리 서명된 URL은 요청한 그대로 표시되지만 감사 요약에서는 여전히 마스킹됩니다. S3 클라이언트는 연결 옵션을 명시적으로 전달하며 `S3_*` / `AWS_*` 환경 변수나 cwd `.env`를 읽지 않습니다.
- **SSH**: 연결 정보와 이번 작업의 자격 증명은 로컬 RPC를 통해 server 측 내장 `ssh2` 드라이버로 일시 전달됩니다(같은 머신 server만). 호스트 키는 플러그인 데이터 디렉터리의 `known_hosts`로 검증하며, 알 수 없는 호스트는 accept-new로 기록합니다. 임시 개인 키 파일을 만들지 않고 시스템 OpenSSH를 호출하지 않습니다.
- **SSH 파일 전송**: 내장 `ssh2` SFTP를 사용합니다(로컬 `scp` 미사용). 업로드는 원격에 쓰므로 확인이 필요하고 읽기 전용 연결에서는 거부됩니다. 다운로드는 원격을 읽고 로컬에 쓰므로 확인이 필요하지만 읽기 전용 연결에서도 허용됩니다. 상대 로컬 경로는 현재 작업 영역을 기준으로 해석되며 확인 대화상자에 전체 로컬/원격 경로가 표시됩니다. 단일 파일만 지원합니다.
- **SQL 파일 내보내기/가져오기**: `db_import`는 승인 모델을 사용하지 않으며 승인이 필요할 때 바로 사람 확인으로 진행합니다. '항상 허용'은 다른 작업과 같은 저장/세션 규칙을 따릅니다(`save`를 전달하고 세션 규칙으로 건너뛸 수 있으며 대체 대화상자는 `allowAlways`를 따름). 읽기 전용 연결은 사전 검사 전에 가져오기를 거부합니다. 플러그인은 SQL 파일 내용(가져오기 문장/데이터 행과 내보내기 내용)을 도구 결과, 스냅샷, 작업 스트림의 `summary`/`command`/`stdout`/`stderr`, 감사 기록(출력 요약 포함), 알림, 자체 오류 메시지에 기록하지 않습니다. 노출되는 것은 경로, 바이트 수, 문장/행/분류 통계, 문장 번호/줄 번호, 마스킹된 오류뿐입니다(데이터베이스가 반환한 오류 메시지는 자격 증명 마스킹과 잘라내기만 거쳐 전달됩니다). 사전 검사 오류에는 SQL 텍스트가 없습니다. 내보내기는 선택한 작업 영역 경로에 평문 UTF-8 `.sql` 파일을 쓰고 기존 파일 덮어쓰기를 거부합니다. 내보낸 파일은 직접 안전하게 보관하세요. 내보내기와 가져오기는 같은 머신의 내장 드라이버로만 실행되며 저장된 연결이 필요합니다. 상대 경로 또는 기본 내보내기 경로에는 작업 영역 디렉터리도 필요합니다.
- **감사 마스킹**: 일반적인 비밀번호/토큰/URL 자격 증명, 개인 키 블록, SQL `IDENTIFIED BY`, Redis 인증 인수, AWS/S3 자격 증명 및 미리 서명된 URL 쿼리 서명을 포함합니다.
- **계정 가져오기/내보내기**: 내보내기 파일은 사용자 암호 구문으로 암호화되며(scrypt N=32768/r=8/p=1 + AES-256-GCM, 헤더 인증 포함) 암호문과 형식/KDF 메타데이터만 포함합니다. 암호 구문은 저장·로그·감사·스냅샷·알림에 기록되지 않습니다. 평문 자격 증명은 OS 키체인, app 하프 메모리(완료/취소/실패 후 해제), server `vaultSeal`/`vaultOpen`(`node:crypto`)의 일시적 로컬 RPC 인자에만 존재하며 GUI가 `Servers.Endpoint().sameMachine === true`를 확인한 뒤에만 호출됩니다. window 하프는 키체인 평문을 읽지 않고 가져오기 미리보기 스냅샷에는 자격 증명이나 파일 경로가 없습니다. 가져오기/내보내기는 감사 항목을 쓰지 않으며 AI 도구를 노출하지 않습니다.

## 알려진 제한 사항

- **SSH**: 내장 `ssh2` 드라이버는 `~/.ssh/config`를 읽지 않으며 ssh-agent, ProxyJump 또는 하드웨어 키를 지원하지 않습니다. 파일 전송은 단일 파일 SFTP만 지원합니다.
- **Redis**: Bun 네이티브 `Bun.RedisClient`에 의존하며 Redis 7.2+가 필요합니다. Sentinel, Cluster, TLS 설정 항목, 게시/구독/블로킹 대기열 소비, 트랜잭션 조정을 지원하지 않으며 단일 명령만 지원합니다.
- **S3**: Bucket 생성/삭제, 교차 Bucket 작업, 멀티파트 대용량 업로드, 바이너리 쓰기, 객체 복사/이동, 버전 관리/ACL/태그/SSE, 사용자 지정 TLS CA, SSH 터널을 제공하지 않습니다. `s3_read`는 기본 최대 64KB, `s3_write`는 최대 256K자, `s3_presign`은 GET/HEAD만 지원합니다. Bun `S3Client`에는 종료/중단 API가 없어 시간 초과/취소 후에도 기저 HTTP 요청이 서버 측에서 계속 완료될 수 있습니다.
- **MySQL**: 원격 MySQL 8에 TLS 없이 직접 연결할 때 기본 `caching_sha2_password`를 사용하면 RSA 공개 키 대체 공격을 피하기 위해 `allowPublicKeyRetrieval`을 의도적으로 비활성화하므로 인증이 실패할 수 있습니다. SSH 터널이나 `mysql_native_password` 계정을 사용하세요. 현재 TLS CA UI는 제공되지 않습니다.
- **읽기 전용 분류**: 휴리스틱 허용 목록 기반이며 확인 창을 띄울지 결정할 뿐 샌드박스가 아닙니다. 읽기 전용 연결은 쓰기로 분류된 작업을 거부하지만 읽기 작업은 여전히 민감한 데이터를 읽어 AI에게 보여 줄 수 있습니다. AI 자동 승인은 보조 판단일 뿐 안전을 보장하지 않으며, 작업 내용(자격 증명 제외)을 선택한 모델 제공자에게 전송합니다.
- **다중 작업 영역**: 창 폴링이 없으면 작업은 미청구 시간 초과 후 실패하며 패널을 열라는 안내가 표시됩니다.
- **계정 가져오기/내보내기**: 로컬(같은 컴퓨터) OpenCode server가 필요합니다. 내보내기는 항상 다운로드 폴더에 저장되며(저장 위치 선택 없음) 고정 `.json` 암호화 봉투 형식을 사용합니다. 암호 구문을 잊으면 복구할 수 없습니다. 평문 내보내기는 제공하지 않습니다. 전역 설정, 호스트 saved approval, 세션 규칙, 감사 항목, known_hosts는 전송되지 않습니다. 가져오기는 연결을 테스트하지 않습니다(별도로 확인하세요).
- **SQL 파일 내보내기/가져오기**: `mysqldump` / `pg_dump` / `mysql` / `psql` CLI를 사용하지 않습니다(내장 드라이버만). PostgreSQL `COPY ... FROM stdin` 블록과 psql 메타 명령은 지원하지 않습니다(`pg_dump --inserts` 또는 이 플러그인의 `db_export` 출력을 사용하세요). MySQL 공간/알 수 없는 유형 컬럼(`geometry`, `point` 등)은 데이터를 포함하면 테이블과 컬럼을 명시한 오류로 내보내기가 실패합니다(`includeData=false` 구조만 내보내기는 가능). MySQL DDL은 암시적 커밋이므로 가져오기 중 실패하면 앞선 문장이 적용된 채 남을 수 있습니다. PostgreSQL 구조 내보내기는 enum이 아닌 사용자 정의 유형(domain/composite/range) 컬럼이 있으면 오류가 납니다(`includeSchema=false` 데이터만 내보내기는 가능). `tables`에 파티션 테이블을 지정하면 오류가 나고 전체 데이터베이스 내보내기에서는 파티션 테이블이 조용히 제외됩니다. 구체화된 뷰 데이터는 내보내지 않습니다(`WITH NO DATA` 정의만 내보냄). 현재 스키마만 내보내기/가져오기하며 교차 스키마는 지원하지 않습니다. 기본 키가 없는 큰 테이블은 느린 `LIMIT`/`OFFSET` 페이징을 사용합니다(MySQL 일관된 스냅샷은 InnoDB 필요). 기존 내보내기 파일은 덮어쓰지 않습니다. 내보내기 파일은 평문 SQL이며 압축/암호화가 없습니다. 파일 상한 1 GiB, 단일 문장 상한 64M자. GUI 수동 내보내기/가져오기 버튼은 없습니다(AI 도구만). 가져오기에 '오류 시 계속' 또는 문장 수준 재시도 모드는 없습니다. 저장된 연결과 상대/기본 경로에는 작업 영역 디렉터리가 필요합니다. MySQL 내보내기 순서에서는 뷰가 루틴보다 먼저 출력되므로 저장 함수를 호출하는 뷰는 가져오기 시 루틴을 먼저 생성해야 할 수 있습니다.
- **호환성**: OpenCode Desktop 2.6.7(Bun 1.4.4)과 Windows 환경에서 검증되었습니다. macOS/Linux의 POSIX 개인 키 권한과 Keychain/Secret Service 백엔드는 인터페이스 계약대로 구현되었으나 각 플랫폼에서 개별 실기 검증은 아직 하지 않았습니다.

## 프로젝트 구조

```text
src/
  index.js              server 플러그인 진입점(@opencode/plugin)
  server.js             도구 등록, RPC, 작업 큐/시간 초과/포맷팅
  lib/
    approval.js         승인 프롬프트 구성 및 모델 출력 엄격 파싱
    classify.js         SSH/SQL/Redis 읽기·쓰기 분류
    db-driver.js        Bun.SQL 내장 드라이버(MySQL/PostgreSQL)
    redis-driver.js     Bun.RedisClient 내장 드라이버
    s3-driver.js        Bun.S3Client 내장 드라이버
    ssh-driver.js       ssh2 내장 드라이버(SSH 실행/SFTP/터널)
    sql-dump.js         SQL 내보내기 방언 도우미(식별자/리터럴/INSERT/헤더·푸터)
    sql-file.js         스트리밍 SQL 파일 분할·분류·사전 검사 스캐너
    vault-crypto.js     계정 내보내기 암호 구문 암호화 봉투(scrypt + AES-256-GCM)
    parse.js            결과 포맷팅 및 잘라내기
    jobs.js             작업 큐
    schema-sql.js       스키마 SQL 구성
    secrets.js          개인 키 분할
gui/
  plugin.toml           GUI manifest(contract 1.22, capabilities: secrets/server-rpc)
  app.js                app 영역: 연결/터널/자격 증명/감사/RPC 폴링/내장 드라이버
  init.js               window 영역: 패널, 연결 관리, 설정 페이지 진입점, 확인 대화상자
  locales/              zh / zht / en / ja / ko / de / es / fr UI 문자열(OpenCode 언어 설정을 따름)
  lib/                  GUI CJS 순수 로직(secrets/redact/audit/commands/schema/parse/messages/vault)
test/                   단위 테스트 및 호스트 시뮬레이션 테스트(테스트 444개, 파일 26개)
test-support/           테스트 보조(I18n 모의)
docs/                   설계 사양 및 구현 계획
```

## 개발 및 테스트

```bash
npm test
# 또는
node --test
```

테스트는 읽기/쓰기 분류, 내장 드라이버(실제 Bun S3 환경 격리 회귀 및 ssh2 호스트 키/실행/SFTP/터널 드라이버 포함), RPC 검증/마스킹, GUI 연결 모델과 폼, 승인 방식/범위와 모델 판정 처리, 항상 허용 저장 모드(호스트 saved approval과 세션 권한 규칙), 다국어 인터페이스와 문구, 호스트 시뮬레이션 실행/확인/취소/감사 등을 다룹니다. SQL 파일 내보내기/가져오기 테스트는 스트리밍 분할/분류/사전 검사, 방언 덤프 도우미, 드라이버 내보내기/가져오기 동작, RPC/도구 검증, GUI 사전 검사, 승인이 필요할 때의 사람 확인, 항상 허용 처리를 다룹니다. 현재 `444/444` 테스트가 통과합니다. 계정 가져오기/내보내기 테스트는 암호화 봉투, 부분 내보내기 선택, 가져오기 미리보기 검증, 호스트 시뮬레이션 적용/롤백을 다룹니다.

```bash
node --check src/server.js
node --check src/lib/s3-driver.js
node --check src/lib/ssh-driver.js
node --check src/lib/vault-crypto.js
node --check src/lib/sql-file.js
node --check src/lib/sql-dump.js
node --check gui/app.js
node --check gui/init.js
node --check gui/lib/vault.js
```

### 로컬 RPC 인터페이스(개발자 참고)

GUI와 server 영역은 `remoteops` RPC로 통신합니다:

- `poll` / `finish`: 작업 청구 및 결과 보고
- `driverStatus`: 내장 드라이버 지원 여부 감지(`mysql`/`postgres`/`redis`/`s3`/`ssh`)
- `dbRun` / `dbCancel`: MySQL/PostgreSQL 쿼리
- `dbImportScan` / `dbExportRun` / `dbImportRun`: SQL 파일 사전 검사 및 내보내기/가져오기 실행(`operationStart`/`operationPoll` 경유, 내보내기/가져오기 취소는 `dbCancel`, 사전 검사는 취소 불가)
- `redisRun` / `redisCancel`: Redis 명령
- `s3Run` / `s3Cancel`: S3 객체 작업
- `sshProbe` / `sshExec` / `sshTransfer` / `sshCancel`: SSH 프로브, 명령 실행 및 SFTP 전송
- `sshTunnelStart` / `sshTunnelStop` / `sshTunnelStatus`: SSH 로컬 포트 포워딩 터널
- `vaultSeal` / `vaultOpen`: 계정 내보내기 페이로드 봉인 / 암호 구문으로 암호화된 계정 내보내기 파일 읽기 및 복호화(server `node:crypto`; 같은 컴퓨터 전용)

## 기여

Issue와 Pull Request를 환영합니다. 제출 전에:

1. `node --test`를 실행하고 모든 테스트가 통과하는지 확인합니다.
2. 타사 런타임 의존성은 `ssh2`(및 패키지 메타데이터의 `@opencode/plugin`)로 제한하며, 데이터베이스/Redis/S3/SSH 작업에 외부 CLI를 호출하지 않습니다.
3. 자격 증명을 Store, 로그, 테스트 스냅샷 또는 문서에 기록하지 않습니다.
4. UI 문구를 수정할 때는 간결하게 유지하고 기능적 레이블, 상태, 오류 메시지만 남깁니다.
5. 주요 기능을 변경할 때 모든 언어의 README를 함께 업데이트합니다.

## 라이선스

이 프로젝트는 [MIT License](LICENSE)에 따라 오픈 소스로 제공됩니다.
