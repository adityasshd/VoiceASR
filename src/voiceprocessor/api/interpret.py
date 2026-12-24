from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field

from voiceprocessor.auth import require_auth
from voiceprocessor.runtime import Runtime
from voiceprocessor.schemas import IntentResult

router = APIRouter(dependencies=[Depends(require_auth)])


class TextInput(BaseModel):
    text: str = Field(min_length=1, max_length=2000)


@router.post("/interpret")
async def interpret(request: Request, body: TextInput) -> IntentResult:
    runtime: Runtime = request.app.state.runtime
    return await runtime.run(runtime.intent.parse, body.text)
