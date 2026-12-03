import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ConversationsService } from './conversations.service';
import { SendMessageDto } from './dto/send-message.dto';

@Controller('conversations')
@UseGuards(JwtAuthGuard)
export class ConversationsController {
  constructor(private readonly conversationsService: ConversationsService) {}

  @Get()
  findMine(@CurrentUser('sub') userId: string) {
    return this.conversationsService.findMine(userId);
  }

  @Get(':id/messages')
  getMessages(
    @Param('id') conversationId: string,
    @CurrentUser('sub') userId: string,
  ) {
    return this.conversationsService.getMessages(conversationId, userId);
  }

  @Post(':id/messages')
  sendMessage(
    @Param('id') conversationId: string,
    @CurrentUser('sub') userId: string,
    @Body() dto: SendMessageDto,
  ) {
    return this.conversationsService.sendMessage(conversationId, userId, dto);
  }
}
