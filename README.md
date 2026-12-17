# HOYULCRAZY Chat

Netlify + Pusher Channels + Netlify Blobs로 동작하는 가벼운 실시간 채팅 사이트입니다.

## 제공 기능
- 닉네임 입력
- 공개 채팅방 만들기
- 비밀번호 채팅방 만들기
- Pusher private channel을 이용한 방별 실시간 메시지
- Netlify Blobs에 최근 메시지 최대 200개 저장
- 비밀번호는 8글자 이상이며 서버에서 salt + scrypt 해시로 확인
- 채팅방 메시지/기록 요청은 서버에서 입장 티켓을 검증

## Netlify 환경변수
Netlify Project configuration > Environment variables에 아래 변수가 있어야 합니다.

| 이름 | 값 | Secret |
|---|---|---|
| `PUSHER_APP_ID` | Pusher 대시보드의 App ID | 선택 사항(서버만 사용) |
| `PUSHER_KEY` | Pusher 대시보드의 Key | 아니요(브라우저 연결에 공개되는 값) |
| `PUSHER_SECRET` | Pusher 대시보드의 Secret | 반드시 예 |
| `PUSHER_CLUSTER` | 예: `ap3` | 아니요 |

네 변수 설정은 이 이름들과 일치해야 합니다. 값은 저장소 코드에 넣지 마세요.

## 배포
1. 이 프로젝트의 파일들을 GitHub 저장소 루트에 업로드합니다.
2. Netlify 사이트가 그 GitHub 저장소와 연결되어 있는지 확인합니다.
3. Netlify가 저장소의 `netlify.toml`을 읽도록 새 배포를 실행합니다.
4. Netlify Deploy log에서 Functions가 성공적으로 번들링되었는지 확인합니다.
5. 배포가 끝나면 사이트를 새로고침해서 방 생성, 방 입장, 메시지 전송을 테스트합니다.

주의: Netlify Functions가 포함되어 있어 정적 HTML만 드래그 앤 드롭하는 방식으로는 이 프로젝트를 완전히 배포할 수 없습니다. Git 연결 또는 Netlify CLI 배포가 필요합니다.

## 동작 구조
- Pusher는 실시간 이벤트 전송을 맡습니다.
- Netlify Functions는 Pusher Secret을 서버에서 사용하고, 방 입장/채널 인증/메시지 전송을 확인합니다.
- Netlify Blobs는 방 정보와 최근 메시지 기록을 저장합니다.
- Pusher Secret은 브라우저로 전송하지 않습니다.

## 사용 시 주의
이 사이트에는 계정 로그인, 신고/차단, 운영자 관리 기능이 없습니다. 비밀번호 방은 입장 확인을 제공하지만, 친구에게만 비밀번호를 알려 주세요. 공개 채팅 주소를 널리 퍼뜨리지 말고, 개인정보나 민감한 내용을 채팅에 쓰지 마세요. 메시지는 방별 최근 200개까지만 보관하도록 설정되어 있습니다.
