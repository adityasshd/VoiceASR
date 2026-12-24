from typing import Annotated, Any

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile

from voiceprocessor.api.process import read_upload
from voiceprocessor.auth import require_auth
from voiceprocessor.runtime import Runtime
from voiceprocessor.storage.speakers import validate_speaker_id

router = APIRouter(prefix="/speakers", dependencies=[Depends(require_auth)])


@router.get("")
async def list_speakers(request: Request) -> dict[str, Any]:
    runtime: Runtime = request.app.state.runtime
    assert runtime.store is not None
    return {"speakers": await runtime.run(runtime.store.list)}


@router.post("/enroll")
async def enroll(
    request: Request,
    speaker_id: Annotated[str, Form()],
    files: Annotated[list[UploadFile], File()],
    append: Annotated[bool, Form()] = False,
) -> dict[str, Any]:
    runtime: Runtime = request.app.state.runtime
    validate_speaker_id(speaker_id)
    if not 1 <= len(files) <= 5:
        raise HTTPException(422, "Upload 1–5 reference clips")
    clips = []
    remaining = runtime.settings.max_upload_bytes
    for file in files:
        clip = await read_upload(file, remaining)
        remaining -= len(clip)
        clips.append(clip)
    return await runtime.run(runtime.enroll, speaker_id, clips, append)


@router.post("/reference/check")
async def check_reference(request: Request, file: Annotated[UploadFile, File()]) -> dict[str, Any]:
    """Check a take without creating or replacing a speaker profile."""
    runtime: Runtime = request.app.state.runtime
    data = await read_upload(file, runtime.settings.max_upload_bytes)
    return await runtime.run(runtime.check_reference, data)


@router.delete("/{speaker_id}")
async def delete_speaker(request: Request, speaker_id: str) -> dict[str, Any]:
    runtime: Runtime = request.app.state.runtime
    assert runtime.store is not None
    validate_speaker_id(speaker_id)
    await runtime.run(runtime.store.delete, speaker_id)
    return {"deleted": speaker_id}
