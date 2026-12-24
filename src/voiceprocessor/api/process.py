from typing import Annotated, Any

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile

from voiceprocessor.auth import require_auth
from voiceprocessor.runtime import Runtime
from voiceprocessor.storage.speakers import validate_speaker_id

router = APIRouter(dependencies=[Depends(require_auth)])


async def read_upload(file: UploadFile, limit: int) -> bytes:
    try:
        data = await file.read(limit + 1)
    finally:
        await file.close()
    if len(data) > limit:
        raise HTTPException(413, "Audio upload exceeds the configured limit")
    return data


@router.post("/process")
async def process_audio(
    request: Request, file: Annotated[UploadFile, File()], speaker_id: Annotated[str | None, Form()] = None
) -> dict[str, Any]:
    runtime: Runtime = request.app.state.runtime
    if speaker_id is not None:
        validate_speaker_id(speaker_id)
    data = await read_upload(file, runtime.settings.max_upload_bytes)
    return {"results": await runtime.run(runtime.process, data, speaker_id)}
